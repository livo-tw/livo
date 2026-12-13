import { mapCommentIndex, type CommentIndex } from '@/lib/commentQueries';
import { taskCommentClient, type TaskAttachmentSummary } from '@/lib/taskCommentClient';
import { useEffect, useRef, useState } from 'react';
import { supabase, USING_MOCK_BACKEND } from '@/integrations/supabase/client';
import { toast } from 'sonner';
import i18n from '@/i18n';
import { boardCollections } from '@/lib/boardCollections';
import { fetchBoardRows, type BeginBoardRead } from '@/lib/boardQueries';
import { applyTheme, type ThemeKey } from '@/lib/themes';
import type {
  User, Status, ProductLine, Project, Tag,
  TaskSpec, TaskCheck, TaskTodo, StatusLog,
  TaskDeployment, CustomField, TaskCustomFieldValue,
  TaskTemplate, TaskDependency,
} from '@/types';
import {
  mapUser, mapStatus, mapProductLine, mapProject, mapTag,
  mapTaskSpec, mapTaskCheck, mapTaskTodo, mapStatusLog,
  mapTask, mapCustomField, mapCustomFieldValue, mapTaskTemplate,
  mapTaskDependency,
  type TaskTagRow, type MemberRow,
} from '../mappers';
import { DEFAULT_REQUIRED_FIELDS, type RequiredFieldsConfig } from '../UIContext';

interface InitialLoadDeps {
  setUsers: (u: User[]) => void;
  setStatuses: (s: Status[]) => void;
  setProductLines: (p: ProductLine[]) => void;
  setAllProjects: (p: Project[]) => void;
  setTags: (t: Tag[]) => void;
  setTaskSpecs: (s: TaskSpec[]) => void;
  setTaskChecks: (c: TaskCheck[]) => void;
  setTaskTodos: (t: TaskTodo[]) => void;
  setComments: (c: CommentIndex[]) => void;
  setStatusLogs: (l: StatusLog[]) => void;
  beginBoardRead: BeginBoardRead;
  setCustomFields: (f: CustomField[]) => void;
  setCustomFieldValues: (v: TaskCustomFieldValue[]) => void;
  setTaskTemplates: (t: TaskTemplate[]) => void;
  setTaskDependencies: (d: TaskDependency[]) => void;
  setUserThemeState: (t: ThemeKey) => void;
  readAuthUser?: () => ReturnType<typeof supabase.auth.getUser>;
  setRequiredFields: (f: RequiredFieldsConfig) => void;
  refreshFeatureToggles: () => Promise<void>;
  setIsLoading: (v: boolean) => void;
  setSprintActive: (v: boolean) => void;
  refreshSprints: (keepActiveState?: boolean) => Promise<void>;
}

// A required read returning an error/null is unknown, not an empty collection.
const required = <T,>(p: PromiseLike<{ data: T | null; error?: unknown }>, label: string) =>
  Promise.resolve(p).then(result => {
    if (result.error || result.data === null) throw result.error || new Error(`${label} returned no data`);
    return result;
  });

export function useInitialLoad(deps: InitialLoadDeps) {
  const [loadFailed, setLoadFailed] = useState(false);
  const loadedRef = useRef(false);
  const activeRef = useRef(false);

  useEffect(() => {
    activeRef.current = true;
    if (loadedRef.current) return () => { activeRef.current = false; };
    loadedRef.current = true;
    const boardRead = deps.beginBoardRead('startup');

    const loadAll = async () => {
      deps.setIsLoading(true);
      // Publish the fresh member list independently of large task/history reads.
      // Identity verification must not wait for unrelated application data.
      const membersPromise = required(boardCollections.members(), 'members').then(result => {
        if (activeRef.current && result.data) deps.setUsers(result.data.map(mapUser));
        return result;
      });
      const authPromise = (deps.readAuthUser ? deps.readAuthUser() : supabase.auth.getUser()).catch((e: unknown) => {
        if (activeRef.current) console.error('[LIVO] theme load skipped:', e);
        return { data: { user: null } };
      });
      void Promise.all([membersPromise, authPromise]).then(([{ data: memberRows }, authRes]) => {
        if (!activeRef.current || !memberRows || ('error' in authRes && authRes.error)) return;
        const authUser = authRes.data.user;
        if (!authUser) return;
        const rows = memberRows as MemberRow[];
        const allowEmailSelfLink = USING_MOCK_BACKEND || Boolean(import.meta.env.VITE_API_URL);
        const myRow = rows.find(m => m.auth_id === authUser.id)
          || (allowEmailSelfLink ? rows.find(m => !!authUser.email && m.email === authUser.email) : undefined);
        if (myRow?.theme) {
          const theme = myRow.theme as ThemeKey;
          deps.setUserThemeState(theme);
          applyTheme(theme);
        }
      }).catch(() => { /* The main load reports a member-read failure below. */ });
      // Attach rejection handling immediately while the other reads are running.
      const sprintsPromise = Promise.allSettled([deps.refreshSprints()]);
      const featureTogglesPromise = deps.refreshFeatureToggles();
      const [
        , // Members have already been published independently.
        { data: statusRows },
        { data: plRows },
        { data: projRows },
        { data: tagRows },
        { data: specRows },
        { data: checkRows },
        { data: todoRows },
        { data: commentRows },
        { data: logRows },
        { data: taskRows },
        { data: deployRows },
        { data: attRows },
        { data: legacyRows },
        { data: taskTagRows },
        { data: cfRows },
        { data: cfvRows },
        { data: tmplRows },
        { data: taskDepRows },
        { data: settingsRows },
      ] = await Promise.all([
        membersPromise,
        required(boardCollections.statuses(), 'statuses'),
        required(boardCollections.product_lines(), 'product_lines'),
        required(boardCollections.projects(), 'projects'),
        required(boardCollections.tags(), 'tags'),
        required(boardCollections.task_specs(), 'task_specs'),
        required(boardCollections.task_checks(), 'task_checks'),
        required(boardCollections.task_todos(), 'task_todos'),
        required(boardCollections.comments(), 'comments'),
        required(boardCollections.status_logs(), 'status_logs'),
        required(fetchBoardRows(options => supabase.from('tasks').select('*', options)), 'tasks'),
        required(fetchBoardRows(options => supabase.from('task_deployments').select('*', options)), 'task_deployments'),
        // Production uses the authorized summary for ordinary and private files.
        // The in-memory demo has no summary endpoint.
        required(USING_MOCK_BACKEND ? fetchBoardRows(options => supabase.from('task_attachments').select('id,task_id', options)) : Promise.resolve({ data: [], error: null }), 'task_attachments'),
        required(USING_MOCK_BACKEND ? fetchBoardRows(options => supabase.from('comments').select('id,task_id', options).not('attachment_url', 'is', null)) : Promise.resolve({ data: [], error: null }), 'legacy_attachments'),
        required(fetchBoardRows(options => supabase.from('task_tags').select('*', options)), 'task_tags'),
        required(boardCollections.custom_fields(), 'custom_fields'),
        required(boardCollections.task_custom_field_values(), 'task_custom_field_values'),
        required(boardCollections.task_templates(), 'task_templates'),
        required(boardCollections.task_dependencies(), 'task_dependencies'),
        Promise.resolve(supabase.from('system_settings').select('*').eq('key', 'required_fields').maybeSingle())
          .then(result => {
            if (result.error) throw result.error;
            return result; // No row is valid on a new workspace.
          }),
      ]);
      if (!activeRef.current) return;
      let mediaSummary:TaskAttachmentSummary|null=null;
      if (!activeRef.current) return;
      if(!USING_MOCK_BACKEND&&taskRows?.length)try{mediaSummary=await taskCommentClient.summary(taskRows.map(row=>row.id));}catch{/* Keep task availability while marking unreadable aggregates unknown. */}
      if(!activeRef.current)return;

      if (cfRows) deps.setCustomFields(cfRows.map(mapCustomField));
      if (cfvRows) deps.setCustomFieldValues(cfvRows.map(mapCustomFieldValue));
      if (tmplRows) deps.setTaskTemplates(tmplRows.map(mapTaskTemplate));
      if (taskDepRows) deps.setTaskDependencies(taskDepRows.map(mapTaskDependency));

      if (settingsRows?.value) {
        deps.setRequiredFields({ ...DEFAULT_REQUIRED_FIELDS, ...(settingsRows.value as Partial<RequiredFieldsConfig>) });
      }

      if (statusRows) deps.setStatuses(statusRows.map(mapStatus));
      if (plRows) deps.setProductLines(plRows.map(mapProductLine));
      if (projRows) deps.setAllProjects(projRows.map(mapProject));
      if (tagRows) deps.setTags(tagRows.map(mapTag));
      if (specRows) deps.setTaskSpecs(specRows.map(mapTaskSpec));
      if (checkRows) deps.setTaskChecks(checkRows.map(mapTaskCheck));
      if (todoRows) deps.setTaskTodos(todoRows.map(mapTaskTodo));
      if (commentRows) deps.setComments(commentRows.map(mapCommentIndex));
      if (logRows) deps.setStatusLogs(logRows.map(mapStatusLog));

      if (taskRows) {
        const dm = new Map<string, TaskDeployment[]>();
        (deployRows || []).forEach(d => {
          const arr = dm.get(d.task_id) || [];
          arr.push({ environment: d.environment, status: d.status, deployDate: d.deploy_date || undefined });
          dm.set(d.task_id, arr);
        });
        const attCounts = new Map<string, number>();
        (attRows || []).forEach(a => {
          attCounts.set(a.task_id, (attCounts.get(a.task_id) || 0) + 1);
        });
        legacyRows?.forEach(c => {
          attCounts.set(c.task_id, (attCounts.get(c.task_id) || 0) + 1);
        });
        const tagMap = new Map<string, string[]>();
        ((taskTagRows || []) as TaskTagRow[]).forEach(tt => {
          const arr = tagMap.get(tt.task_id) || [];
          arr.push(tt.tag_id);
          tagMap.set(tt.task_id, arr);
        });
        boardRead.publish(taskRows.map(r => ({ ...mapTask(r), deployments: dm.get(r.id) || [], commentCount: mediaSummary?.commentCounts[r.id] ?? r.comment_count, attachmentCount: mediaSummary?.counts[r.id] ?? (attCounts.get(r.id)||0), attachmentSummaryKnown: USING_MOCK_BACKEND || Object.prototype.hasOwnProperty.call(mediaSummary?.counts||{},r.id), tagIds: tagMap.get(r.id) || undefined })), dm);
      }

      const [sprintReads] = await Promise.all([sprintsPromise, featureTogglesPromise]);
      if (!activeRef.current) return;
      if (sprintReads[0].status === 'rejected') {
        toast.error(i18n.t('sprint.refreshFailed'));
        throw sprintReads[0].reason;
      }
      // Starting a sprint is an explicit lifecycle command. A read or reload
      // must never create a new sprint or move backlog cards implicitly.


      deps.setIsLoading(false);
    };
    loadAll().catch(err => {
      if (activeRef.current) {
        console.error('[LIVO] loadAll failed:', err);
        setLoadFailed(true);
        deps.setIsLoading(false);
      }
    }).finally(boardRead.close);
    return () => { activeRef.current = false; };
  }, []);
  return { loadFailed };
}
