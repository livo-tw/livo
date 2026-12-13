import { fetchBoardRows } from '@/lib/boardQueries';
import { useState, useRef, useEffect } from 'react';
import { supabase, USING_MOCK_BACKEND } from '@/integrations/supabase/client';
import { taskCommentClient } from '@/lib/taskCommentClient';
import { logActivity } from '@/lib/activityLog';
import { getWorkspaceStorageLimitBytes } from '@/lib/workspaceQuota';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_MB } from '@/lib/uploadLimits';
import { toast } from 'sonner';
import i18n from '@/i18n';
import type { Task } from '@/types';
import type { Tables } from '@/integrations/supabase/types';

const MAX_FILE_SIZE = MAX_UPLOAD_BYTES;

type Deps = {
  task: Task | null;
  currentMemberId: string;
  allTasks: Task[];
  setAllTasks: (tasks: Task[]) => void;
  /** Asks before something is deleted for good. */
  confirm?: (options: { title?: string; description: string; destructive?: boolean }) => Promise<boolean>;
};

export const useTaskAttachments = ({ task, currentMemberId, allTasks, setAllTasks, confirm }: Deps) => {
  const [rows, setAttachments] = useState<Tables<'task_attachments'>[]>([]);
  const [read, setRead] = useState<{ scope: string; status: 'loading' | 'error' | 'ready' }>();
  const generation = useRef(0);
  const scope = JSON.stringify([task?.id, currentMemberId]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const attachmentStatus = read?.scope === scope ? read.status : 'loading';
  const attachments = attachmentStatus === 'ready' ? rows : [];
  const [fileUploading, setFileUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [storageUsed, setStorageUsed] = useState<number | null>(null);
  // Cloud-beta workspaces have a real quota (500MB). Everywhere else there is no
  // quota, so the limit stays null and the meter shows usage only.
  const [storageLimit, setStorageLimit] = useState<number | null>(null);
  useEffect(() => {
    getWorkspaceStorageLimitBytes().then((v) => { if (v) setStorageLimit(v); });
  }, []);

  const loadAttachments = async (taskId: string) => {
    if (scope !== currentScope.current || taskId !== task?.id) return;
    const ticket = ++generation.current;
    setRead({ scope, status: 'loading' });
    const { data, error } = await fetchBoardRows<Tables<'task_attachments'>>(
      options => supabase.from('task_attachments').select('*', options).eq('task_id', taskId),
      (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
    );
    if (scope !== currentScope.current || ticket !== generation.current) return;
    if (error || !data) {
      setRead({ scope, status: 'error' });
      setAttachments([]);
      return;
    }
    setAttachments(data);
    setRead({ scope, status: 'ready' });
  };

  const loadStorageUsage = async () => {
    try{
      if(!USING_MOCK_BACKEND){const summary=await taskCommentClient.summary([]);setStorageUsed(summary.storageUsedBytes);return;}
      const {data:attachData,error:first}=await supabase.from('task_attachments').select('file_size');
      const {data:commentData,error:second}=await supabase.from('comments').select('attachment_size');
      if(first||second||!attachData||!commentData)throw new Error('storage_unknown');
      setStorageUsed(attachData.reduce((sum,row)=>sum+(Number(row.file_size)||0),0)+commentData.reduce((sum,row)=>sum+(Number(row.attachment_size)||0),0));
    }catch{setStorageUsed(null);}
  };

  // Load initial storage usage
  useEffect(() => { if (task) void loadStorageUsage(); }, [scope]);

  // Subscribe to attachment realtime changes for current task
  useEffect(() => {
    if (!task) return;
    const taskId = task.id;
    const channel = supabase
      .channel(`task-attachments-${taskId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'task_attachments', filter: `task_id=eq.${taskId}` }, () => {
        loadAttachments(taskId);
      })
      .subscribe();
    loadAttachments(taskId);
    return () => { generation.current++; supabase.removeChannel(channel); };
  }, [scope]);

  const handleFileUpload = async (files: FileList) => {
    if (!task || files.length === 0) return;
    const oversized = Array.from(files).filter(f => f.size > MAX_FILE_SIZE);
    if (oversized.length > 0) {
      toast.error(i18n.t('taskDetail.attachments.fileSizeExceeded', { files: oversized.map(f => f.name).join(', '), size: MAX_UPLOAD_MB }));
      return;
    }
    setFileUploading(true);
    const failedFiles: string[] = [];
    let firstErrMsg = '';
    let successCount = 0;
    for (const file of Array.from(files)) {
      const ext = file.name.split('.').pop() || '';
      const storagePath = `${task.id}/${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
      // Store the SERVER's effective path — cloud workspaces get a ws/ prefix.
      const { data: up, error } = await supabase.storage.from('task-images').upload(storagePath, file);
      if (error) {
        if (!firstErrMsg && error.message) firstErrMsg = error.message; // e.g. beta 空間已滿
        failedFiles.push(file.name);
        continue;
      }
      const { error: recordError } = await supabase.from('task_attachments').insert({
        task_id: task.id, file_name: file.name, file_size: file.size,
        file_type: file.type, storage_path: up?.path || storagePath, uploaded_by: currentMemberId,
      });
      if (recordError) {
        if (!firstErrMsg) firstErrMsg = recordError.message;
        failedFiles.push(file.name);
        continue;
      }
      successCount++;
    }
    await loadAttachments(task.id);
    await loadStorageUsage();
    setAllTasks(prev => prev.map(t => t.id === task.id ? { ...t, attachmentCount: t.attachmentCount + successCount } : t));
    setFileUploading(false);
    if (failedFiles.length > 0) {
      toast.error(
        i18n.t('taskDetail.attachments.uploadFailed', { files: failedFiles.join(', ') }) +
          (firstErrMsg ? `（${firstErrMsg}）` : '')
      );
    }
    if (successCount > 0) {
      logActivity(currentMemberId, 'upload_file', Array.from(files).filter(f => !failedFiles.includes(f.name)).map(f => f.name).join(', '), task.id, task.taskKey);
      toast.success(i18n.t('taskDetail.attachments.uploadSuccess', { count: successCount }));
    }
  };

  const deleteAttachment = async (att: Tables<'task_attachments'>) => {
    if (!task) return;
    if (confirm && !(await confirm({ title: i18n.t('taskDetail.attachments.deleteTitle'), description: i18n.t('taskDetail.attachments.deleteConfirm', { name: att.file_name }), destructive: true }))) return;
    // The record goes first: a failed delete keeps the file usable, and a leftover file is only storage.
    const { error } = await supabase.from('task_attachments').delete().eq('id', att.id);
    if (error) { toast.error(i18n.t('error.deleteFailed') + error.message); return; }
    const removed = await supabase.storage.from('task-images').remove([att.storage_path]);
    if (removed.error) console.error('[LIVO] attachment file not removed:', removed.error.message);
    setAttachments(prev => prev.filter(a => a.id !== att.id));
    const newAttCount = Math.max(0, task.attachmentCount - 1);
    setAllTasks(prev => prev.map(t => t.id === task.id ? { ...t, attachmentCount: newAttCount } : t));
    await loadStorageUsage();
    logActivity(currentMemberId, 'delete_file', att.file_name, task.id, task.taskKey);
    toast.success(i18n.t('taskDetail.attachments.deleted'));
  };

  const getPublicUrl = (path: string) => {
    const { data } = supabase.storage.from('task-images').getPublicUrl(path);
    return data.publicUrl;
  };

  return {
    attachments, attachmentStatus,
    fileUploading,
    fileInputRef,
    storageUsed,
    STORAGE_LIMIT: storageLimit,
    MAX_FILE_SIZE,
    loadAttachments,
    loadStorageUsage,
    handleFileUpload,
    deleteAttachment,
    getPublicUrl,
  };
};
