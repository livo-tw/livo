import { verifySnapshot } from '@/lib/backupSnapshot';
import { containsApprovalRestoreData } from '@/lib/approval/restoreGuard';
import { containsTaskWorkRestoreData } from '@/lib/taskWork/restoreGuard';
import { assertKnowledgeRestoreSafe } from '@/lib/knowledgeWork/restoreGuard';
import { fromTable } from '@/lib/supabaseQuery';
import { taskCommentClient } from '@/lib/taskCommentClient';
import { missingRestoreEnvironments, parseDeploymentEnvironments } from '@/lib/deploymentEnvironments';
import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Clock, FileText, AlertTriangle, Trash2, Download, RefreshCw, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { supabase, USING_MOCK_BACKEND } from '@/integrations/supabase/client';
import { fnUrl } from '@/lib/apiBase';
import { logActivity } from '@/lib/activityLog';
import { toast } from 'sonner';
import { useConfirmDialog } from '@/components/ConfirmDialog';
import UpgradePrompt from '@/components/UpgradePrompt';
import type { FeatureName } from '@/lib/license';

interface BackupSettings {
  id: string;
  enabled: boolean;
  interval_days: number;
  backup_hour: number;
  notify_email: string;
  notify_channel: string;
  last_backup_at: string | null;
  task_notify_channel: string;
  task_notify_types: string[];
  dm_notify_enabled: boolean;
  dm_notify_start_hour: number;
  dm_notify_end_hour: number;
  updated_at: string;
}

interface BackupRecord {
  id: string;
  filename: string;
  file_size: number;
  storage_path: string;
  created_at: string;
}

export type { BackupSettings };

interface AdminBackupSectionProps {
  currentMemberId: string;
  hasFeature: (feature: FeatureName) => boolean;
  backupSettings: BackupSettings | null;
  setBackupSettings: React.Dispatch<React.SetStateAction<BackupSettings | null>>;
  saveBackupSettings: (updates: Partial<BackupSettings>) => Promise<void>;
}

type TaskCommentRestoreIssue = 'restoreBlockedPrivate' | 'restoreCoverageUnknown';
/** This validates coverage, never grants database mutation authority. */
export function taskCommentRestoreIssue(backup: Record<string, unknown>, input: unknown): TaskCommentRestoreIssue | null {
  const valid = (value: unknown): value is Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const row = value as Record<string, unknown>;
    return row.kind === 'task_comment_private_media' && row.coveredByJsonBackup === false && row.requiresDatabaseAndPrivateStorageBackup === true && row.commandReceiptsExcluded === true && Number.isSafeInteger(row.retainedMetadata) && Number(row.retainedMetadata) >= 0;
  };
  for (const table of ['task_comment_uploads','task_comment_commands','task_comment_edit_commands']) {
    if (table in backup && (!Array.isArray(backup[table]) || (backup[table] as unknown[]).length)) return 'restoreBlockedPrivate';
  }
  if (!valid(input)) return 'restoreCoverageUnknown';
  if (Number(input.retainedMetadata) > 0) return 'restoreBlockedPrivate';
  if (backup.task_comment_backup_manifest !== undefined) {
    const rows = backup.task_comment_backup_manifest;
    if (!Array.isArray(rows) || rows.length !== 1 || !valid(rows[0]) || rows[0].coverageKnown !== true || rows[0].commandReceiptsNeverReplayed !== true || rows[0].privateObjectBytesExcluded !== true) return 'restoreCoverageUnknown';
    if (Number(rows[0].retainedMetadata) > 0) return 'restoreBlockedPrivate';
  }
  return null;
}

const AdminBackupSection = ({
  currentMemberId, hasFeature, backupSettings, setBackupSettings, saveBackupSettings,
}: AdminBackupSectionProps) => {
  const { t } = useTranslation();
  const [backupHistory, setBackupHistory] = useState<BackupRecord[]>([]);
  const [manualBackingUp, setManualBackingUp] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const jsonRestoreRef = useRef<HTMLInputElement>(null);
  const { confirm, ConfirmDialog } = useConfirmDialog();

  const identity = useRef(0);
  const requestId = useRef(0);
  const [historyError, setHistoryError] = useState(false);
  const [historyMore, setHistoryMore] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  useEffect(() => {
    setBackupHistory([]);
    void loadBackupHistory();
    return () => { identity.current++; requestId.current++; };
  }, [currentMemberId]);

  const loadBackupHistory = async (append = false) => {
    const request = ++requestId.current;
    setHistoryLoading(true);
    setHistoryError(false);
    try {
      const query = supabase.from('backup_history').select('*', { count: 'exact' })
        .order('created_at', { ascending: false }).order('id', { ascending: false });
      const offset = append ? backupHistory.length : 0;
      const { data, error, count } = await (append ? query.range(offset, offset + 19) : query.limit(20));
      if (request !== requestId.current) return;
      if (error || !Array.isArray(data) || (!data.length && count != null && offset < count)) throw new Error();
      const rows = append ? [...backupHistory, ...data] : data;
      if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error();
      setBackupHistory(rows);
      setHistoryMore(count != null ? rows.length < count : data.length === 20);
    } catch {
      if (request === requestId.current) {
        setBackupHistory([]);
        setHistoryMore(false);
        setHistoryError(true);
      }
    } finally {
      if (request === requestId.current) setHistoryLoading(false);
    }
  };

  const handleManualBackup = async () => {
    try {
      if (USING_MOCK_BACKEND) throw new Error(t('adminBackup.restoreServerOnly'));
      const actor = identity.current;
      setManualBackingUp(true);
      const url = fnUrl('scheduled-backup');
      const { data: { session } } = await supabase.auth.getSession();
      if (actor !== identity.current) return;
      if (!session?.access_token) throw new Error(t('adminBackup.qaRestoreLogin'));
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ manual: true }),
      });
      const data = await resp.json();
      if (actor !== identity.current) return;
      if (!resp.ok || data?.success !== true || !Number.isSafeInteger(data.totalRecords) || data.totalRecords < 0) {
        toast.error(t('adminBackup.errorPrefix') + (data?.error || t('common.unknownError')));
      } else {
        toast.success(t('adminBackup.successPrefix') + data.totalRecords + t('adminBackup.recordsSuffix'));
        if (currentMemberId) {
          await logActivity(currentMemberId, 'manual_backup', `手動備份完成，共 ${data.totalRecords} 筆資料`, undefined, undefined, 'system');
        }
        await loadBackupHistory();
      }
    } catch (err: unknown) {
      toast.error(t('adminBackup.errorPrefix') + (err instanceof Error ? err.message : String(err)));
    } finally {
      setManualBackingUp(false);
    }
  };

  const handleDownloadBackup = async (record: BackupRecord) => {
    const actor = identity.current;
    const { data, error } = await supabase.storage.from('backups').download(record.storage_path);
    if (actor !== identity.current) return;
    if (error || !data) { toast.error(t('adminBackup.downloadFailed')); return; }
    const url = URL.createObjectURL(data);
    const a = document.createElement('a');
    a.href = url;
    a.download = record.filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDeleteBackup = async (record: BackupRecord) => {
    if (!(await confirm({ description: t('adminBackup.confirmDelete', { name: record.filename }), title: t('adminBackup.confirmTitle'), destructive: true }))) return;
    // The history row goes first: if that fails the backup stays listed and downloadable.
    const { error } = await supabase.from('backup_history').delete().eq('id', record.id);
    if (error) { toast.error(t('error.deleteFailed') + error.message); return; }
    const removed = await supabase.storage.from('backups').remove([record.storage_path]);
    if (removed.error) {
      toast.error(t('error.deleteFailed') + removed.error.message);
      await loadBackupHistory();
      return;
    }
    toast.success(t('adminBackup.deletedSuccess'));
    loadBackupHistory();
  };

  const handleRestoreClick = () => {
    if (!USING_MOCK_BACKEND) { toast.error(t('approvalCommand.serverRestore')); return; }
    jsonRestoreRef.current?.click();
  };

  const handleRestoreSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    // This multi-request browser restore cannot protect a live backend against
    // concurrent submissions. Real databases require an administrator's full
    // database restore; license/auth-local modes do not imply a mock backend.
    if (!USING_MOCK_BACKEND) {
      toast.error(t('approvalCommand.serverRestore'));
      if (jsonRestoreRef.current) jsonRestoreRef.current.value = '';
      return;
    }
    if (!(await confirm({ description: t('adminBackup.confirmRestore'), title: t('adminBackup.confirmTitle'), destructive: true }))) {
      if (jsonRestoreRef.current) jsonRestoreRef.current.value = '';
      return;
    }

    try {
      setRestoring(true);
      const jsonText = await file.text();
      const backup = JSON.parse(jsonText) as Record<string, Record<string, unknown>[]>;
      await verifySnapshot(backup);
      if (containsApprovalRestoreData(backup)) throw new Error(t('approvalCommand.serverRestore'));
      if (containsTaskWorkRestoreData(backup)) throw new Error(t('taskWork.restoreWorkData'));
      try {
        assertKnowledgeRestoreSafe(backup);
        const check = await supabase.functions.invoke('knowledge-restore-check', { body: {} });
        if (check.error || check.data?.available !== true) throw new Error('knowledge_requires_server_restore');
      } catch {
        throw new Error(t('knowledgeWork.errors.knowledge_requires_server_restore'));
      }
      const liveWork = await Promise.all([
        fromTable(supabase, 'task_work_events').select('id').limit(1),
        fromTable(supabase, 'task_work_receipts').select('id').limit(1),
        fromTable(supabase, 'tasks').select('id').or('assignee_revision.neq.0,reviewer_revision.neq.0,assignee_acknowledged_at.not.is.null,reviewer_acknowledged_at.not.is.null').limit(1),
        fromTable(supabase, 'task_checks').select('id').neq('version', 0).limit(1),
        fromTable(supabase, 'task_todos').select('id').neq('version', 0).limit(1),
      ]);
      if (liveWork.some(result => result.error || !Array.isArray(result.data))) throw new Error(t('taskWork.errors.work_unavailable'));
      if (liveWork.some(result => result.data?.length)) throw new Error(t('taskWork.restoreWorkData'));
      if (backup.task_deadline_history?.length || backup.task_reminder_preferences?.length) throw new Error(t('taskPlanning.restorePlanningData'));
      const livePlanning = await Promise.all([
        supabase.from('task_deadline_history').select('id').limit(1),
        supabase.from('task_reminder_preferences').select('id').limit(1),
      ]);
      if (livePlanning.some(result => result.error)) throw new Error(t('taskPlanning.errors.planning_unavailable'));
      if (livePlanning.some(result => result.data?.length)) throw new Error(t('taskPlanning.restorePlanningData'));

      const requiredTables = ['tasks', 'members', 'projects', 'statuses', 'sprints', 'product_lines'];
      const missingTables = requiredTables.filter(t => !Array.isArray(backup[t]));
      if (missingTables.length > 0) {
        toast.error(t('adminBackup.missingTables') + ' ' + missingTables.join(', '));
        return;
      }

      // An old JSON backup can omit approval tables while the live database has
      // history. Check both before deleting even the first task child record.
      const liveApprovals = await fromTable(supabase, 'approval_requests').select('id').limit(1);
      if (liveApprovals.error || !Array.isArray(liveApprovals.data) || liveApprovals.data.length)
        throw new Error(t('approvalCommand.serverRestore'));
      const livePointers = await supabase.from('tasks').select('id')
        .or('current_approval_id.not.is.null,approval_status.not.is.null').limit(1);
      if (livePointers.error || !Array.isArray(livePointers.data) || livePointers.data.length)
        throw new Error(t('approvalCommand.serverRestore'));

      // Ordinary restore does not replace system_settings. Check the live catalog
      // before its first destructive step, including when the backup has old settings.
      const environmentResult = await supabase.from('system_settings').select('value').eq('key', 'deployment_environments').maybeSingle();
      if (environmentResult.error) throw environmentResult.error;
      const environments = parseDeploymentEnvironments(environmentResult.data?.value);
      if (!environments) throw new Error(t('deploymentEnvironments.loadFailed'));
      const missingEnvironments = missingRestoreEnvironments(backup.task_deployments, environments.values);
      if (missingEnvironments.length) throw new Error(t('deploymentEnvironments.restoreMissing', { values: missingEnvironments.join(', ') }));

      const hasQa = Object.entries(backup).some(([table, rows]) => table.startsWith('qa_') && (!Array.isArray(rows) || rows.length > 0));
      const restoreQa = async (validateOnly: boolean) => {
        // In the in-memory demo never send an uploaded backup to a real endpoint.
        const { data: result, error } = await supabase.functions.invoke('qa', {
          body: { action: 'restore', tables: backup, validateOnly },
        });
        if (error || !result || result.error) throw new Error(t('adminBackup.qaRestoreFailed'));
        if (result.conflicts?.length || result.missingAssets?.length) throw new Error(
          t('adminBackup.qaRestoreConflicts', { conflicts: result.conflicts?.length || 0, missing: result.missingAssets?.length || 0 }));
        return result;
      };
      // Validate QA references/version conflicts before the existing restore
      // starts changing any ordinary table. QA itself is merged atomically.
      if (hasQa) await restoreQa(true);

      // A fresh privileged count is required immediately before any destructive request.
      // Real backends are already excluded above; this does not make the browser restore atomic.
      let mediaCoverage: unknown;
      try { mediaCoverage = await taskCommentClient.coverage(); }
      catch { throw new Error(t('commentAttachments.restoreCoverageUnknown')); }
      const mediaIssue = taskCommentRestoreIssue(backup, mediaCoverage);
      if (mediaIssue) throw new Error(t(`commentAttachments.${mediaIssue}`));
      const deleteOrder = [
        'comments', 'task_checks', 'task_todos', 'task_specs',
        'task_deployments', 'status_logs', 'notifications',
        'tasks', 'member_manuals', 'sprints',
      ];
      if (deleteOrder.some(table => table in backup && !Array.isArray(backup[table]))) {
        throw new Error(t('adminBackup.missingTables'));
      }
      for (const table of deleteOrder) {
        // An omitted legacy section says nothing about the current rows.
        if (!(table in backup)) continue;
        let deletion;
        if (table === 'sprints') {
          deletion = await supabase.from(table).delete().neq('id', '00000000-0000-0000-0000-000000000000');
        } else {
          deletion = await supabase.from(table as 'comments').delete().neq('id', '___none___');
        }
        if (deletion.error) throw new Error(t('approvalCommand.serverRestore'));
      }

      const insertOrder = [
        'product_lines', 'members', 'member_manuals', 'statuses', 'projects', 'sprints',
        'tasks', 'comments', 'task_specs', 'task_checks', 'task_todos',
        'task_deployments', 'status_logs', 'notifications',
      ];

      let totalInserted = 0;
      for (const table of insertOrder) {
        const rows = backup[table];
        if (!rows || rows.length === 0) continue;
        for (let i = 0; i < rows.length; i += 50) {
          const batch = rows.slice(i, i + 50);
          const { error } = await supabase.from(table as 'tasks').upsert(batch as Record<string, unknown>[]);
          if (error) {
            throw new Error(`Restore ${table} failed: ${error.message}`);
          }
        }
        totalInserted += rows.length;
      }

      if (hasQa) {
        const qaResult = await restoreQa(false);
        totalInserted += qaResult.inserted || 0;
        toast.info(t('adminBackup.qaRestoredNote'));
      }

      toast.success(t('adminBackup.restoreSuccess') + totalInserted + t('adminBackup.recordsSuffix'));
      if (currentMemberId) {
        await logActivity(currentMemberId, 'restore_backup', `從 JSON 備份還原，共 ${totalInserted} 筆資料`, undefined, undefined, 'system');
      }
    } catch (err: unknown) {
      toast.error(t('adminBackup.restoreError') + ' ' + (err instanceof Error ? err.message : String(err)));
      console.error('Restore error:', err);
    } finally {
      setRestoring(false);
      if (jsonRestoreRef.current) jsonRestoreRef.current.value = '';
    }
  };

  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const formatDate = (dateStr: string) => {
    const d = new Date(dateStr);
    return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  return (
    <>
    <div className="space-y-4">
      <h2 className="text-base font-semibold text-foreground flex items-center gap-2 border-b border-border pb-2">
        <Clock size={18} className="text-primary" />
        {t('adminBackup.sectionTitle')}
      </h2>
      {/* Manual backup/restore is allowed for ANY paid license (data-export, standard+).
          Only the SCHEDULED auto-backup settings stay professional-only (json-backup). */}
      {!hasFeature('data-export') ? (
        <UpgradePrompt feature="data-export" inline />
      ) : (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-lg">
              <Clock size={20} className="text-primary" />
              {t('adminBackup.scheduledTitle')}
            </CardTitle>
            <CardDescription>{t('adminBackup.scheduledDesc')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            {!hasFeature('json-backup') && (
              <UpgradePrompt feature="json-backup" inline />
            )}
            {hasFeature('json-backup') && backupSettings && (
              <>
                <div className="flex items-center justify-between">
                  <div>
                    <Label className="text-sm font-medium">{t('adminBackup.enableLabel')}</Label>
                    <p className="text-xs text-muted-foreground mt-0.5">{t('adminBackup.enableDesc')}</p>
                  </div>
                  <Switch checked={backupSettings.enabled} onCheckedChange={(checked) => saveBackupSettings({ enabled: checked })} />
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label className="text-sm">{t('adminBackup.frequencyLabel')}</Label>
                    <Select value={String(backupSettings.interval_days)} onValueChange={(v) => saveBackupSettings({ interval_days: parseInt(v) })}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="1">{t('adminBackup.daily')}</SelectItem>
                        <SelectItem value="3">{t('adminBackup.every3Days')}</SelectItem>
                        <SelectItem value="7">{t('adminBackup.every7Days')}</SelectItem>
                        <SelectItem value="14">{t('adminBackup.every14Days')}</SelectItem>
                        <SelectItem value="30">{t('adminBackup.every30Days')}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-2">
                    <Label className="text-sm">{t('adminBackup.backupTimeLabel')}</Label>
                    <Select value={String(backupSettings.backup_hour)} onValueChange={(v) => saveBackupSettings({ backup_hour: parseInt(v) })}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {Array.from({ length: 24 }, (_, i) => (
                          <SelectItem key={i} value={String(i)}>{String(i).padStart(2, '0')}:00</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div className="space-y-2">
                  <Label className="text-sm">{t('adminBackup.notifyChannelLabel')}</Label>
                  <Input
                    placeholder={t('adminBackup.notifyChannelPlaceholder')}
                    value={backupSettings.notify_channel}
                    onChange={(e) => setBackupSettings({ ...backupSettings, notify_channel: e.target.value })}
                    onBlur={() => saveBackupSettings({ notify_channel: backupSettings.notify_channel })}
                  />
                </div>
                {backupSettings.last_backup_at && (
                  <p className="text-xs text-muted-foreground">{t('adminBackup.lastBackup')}{formatDate(backupSettings.last_backup_at)}</p>
                )}
              </>
            )}
            {/* Manual backup: available to any paid license (data-export), independent of the pro-only scheduled settings. */}
            <Button onClick={handleManualBackup} disabled={manualBackingUp} variant="outline" className="gap-2">
              <RefreshCw size={16} className={manualBackingUp ? 'animate-spin' : ''} />
              {manualBackingUp ? t('adminBackup.backingUp') : t('adminBackup.manualBackup')}
            </Button>
            <p className="text-xs text-muted-foreground">{t('knowledgeWork.teamBackupHint')}</p>
          </CardContent>
        </Card>

        <div className="space-y-6">
          {historyError && <div role="alert">
            {t('common.loadFailed')} <Button variant="outline" onClick={() => void loadBackupHistory()}>{t('common.retry')}</Button>
          </div>}
          {backupHistory.length > 0 && (
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-lg">
                  <FileText size={20} className="text-primary" />
                  {t('adminBackup.historyTitle')}
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="space-y-2 max-h-[240px] overflow-y-auto">
                  {backupHistory.map((record) => (
                    <div key={record.id} className="flex items-center justify-between p-2.5 rounded-md bg-muted/50 hover:bg-muted transition-colors">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <FileText size={14} className="text-muted-foreground flex-shrink-0" />
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-foreground truncate">{record.filename}</p>
                          <p className="text-xs text-muted-foreground">{formatDate(record.created_at)} · {formatFileSize(record.file_size)}</p>
                        </div>
                      </div>
                      <div className="flex items-center gap-0.5 flex-shrink-0">
                        <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => handleDownloadBackup(record)} title={t('adminBackup.download')}><Download size={14} /></Button>
                        <Button variant="ghost" size="icon" className="h-8 w-8 text-destructive hover:text-destructive" onClick={() => handleDeleteBackup(record)} title={t('adminBackup.deleteTooltip')}><Trash2 size={14} /></Button>
                      </div>
                    </div>
                  ))}
                </div>
                {historyMore && <Button disabled={historyLoading} onClick={() => void loadBackupHistory(true)} variant="outline">
                  {t(historyLoading ? 'common.loading' : 'qa.loadMore')}
                </Button>}
              </CardContent>
            </Card>
          )}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-lg">
                <RotateCcw size={20} className="text-primary" />
                {t('adminBackup.restoreTitle')}
              </CardTitle>
              {/* Only the demo restores from JSON; a real workspace needs the server's database and file backups. */}
              <CardDescription>{t(USING_MOCK_BACKEND ? 'adminBackup.restoreDesc' : 'adminBackup.restoreServerOnly')}</CardDescription>
              <p className="text-sm text-muted-foreground">{t('commentAttachments.backupCoverage')}</p>
            </CardHeader>
            {USING_MOCK_BACKEND && <CardContent className="space-y-3">
              <input ref={jsonRestoreRef} type="file" accept=".json" onChange={handleRestoreSelect} className="hidden" />
              <Button onClick={handleRestoreClick} disabled={restoring} variant="outline" className="gap-2">
                <RotateCcw size={16} className={restoring ? 'animate-spin' : ''} />
                {restoring ? t('adminBackup.restoring') : t('adminBackup.restoreButton')}
              </Button>
              <p className="text-xs text-destructive flex items-center gap-1.5">
                <AlertTriangle size={12} className="flex-shrink-0" />
                {t('adminBackup.restoreWarning')}
              </p>
            </CardContent>}
          </Card>
        </div>
      </div>
      )}
    </div>
    {ConfirmDialog}
    </>
  );
};

export default AdminBackupSection;
