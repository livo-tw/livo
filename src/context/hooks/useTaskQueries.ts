import { mapCommentIndex, type CommentIndex } from '@/lib/commentQueries';
import { taskCommentClient, type TaskAttachmentSummary } from '@/lib/taskCommentClient';
import { useState, useCallback, useRef, useEffect } from 'react';
import { supabase, USING_MOCK_BACKEND } from '@/integrations/supabase/client';
import { boardCollections } from '@/lib/boardCollections';
import { toast } from 'sonner';
import i18n from '@/i18n';
import { applyBoardTaskChanges, fetchBoardRows, type BeginBoardRead, type BoardTaskChanges, type BoardTaskEvent } from '@/lib/boardQueries';
import type {
  Task, Status, Tag, TaskSpec, TaskCheck, TaskTodo, StatusLog,
  CustomField, TaskCustomFieldValue, TaskTemplate, TaskDependency, TaskDeployment,
} from '@/types';
import {
  mapTask, mapStatus, mapTag, mapTaskSpec, mapTaskCheck, mapTaskTodo,
  mapStatusLog, mapCustomField, mapCustomFieldValue,
  mapTaskTemplate, mapTaskDependency,
  type TaskTagRow,
} from '../mappers';

// A realtime edit can land after a row was fetched but before the complete
// collection is published. Replay only functional, idempotent relation edits
// received during that read. Each provider and each table has its own journal.
function useLiveRows<T>() {
  type Edit = (rows: T[]) => T[];
  const [rows, setRows] = useState<T[]>([]);
  const journal = useRef<Edit[]>();
  const begin = useCallback(() => {
    const events: Edit[] = [];
    journal.current = events;
    return () => { if (journal.current === events) journal.current = undefined; };
  }, []);
  const apply = useCallback((change: T[] | Edit) => {
    if (typeof change === 'function') {
      journal.current?.push(change);
      setRows(change);
      return;
    }
    setRows(journal.current?.reduce((next, edit) => edit(next), change) ?? change);
  }, []);
  return [rows, apply, begin] as const;
}

// Ignore a superseded refresh and keep the last complete data on failure.
function useBoardRefresh<Row, Value>(
  read: () => Promise<{ data: Row[] | null; error: unknown }>,
  map: (row: Row) => Value,
  publish: (values: Value[]) => void,
  begin?: () => () => void,
) {
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  return useCallback(async () => {
    const ticket = ++generation.current;
    const finish = begin?.();
    try {
      const result = await read();
      if (ticket !== generation.current) return;
      if (result.error || !result.data) {
        console.error('[LIVO] board refresh failed:', result.error);
        toast.error(i18n.t('common.loadFailed'));
        return;
      }
      publish(result.data.map(map));
    } finally {
      finish?.();
    }
  }, [read, map, publish, begin]);
}

export function useTaskQueries() {
  const [allTasks, setAllTasks] = useState<Task[]>([]);
  const [statuses, setStatuses] = useState<Status[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [taskSpecs, setTaskSpecs, beginTaskSpecs] = useLiveRows<TaskSpec>();
  const [taskChecks, setTaskChecks, beginTaskChecks] = useLiveRows<TaskCheck>();
  const [taskTodos, setTaskTodos, beginTaskTodos] = useLiveRows<TaskTodo>();
  const [comments, setComments, beginComments] = useLiveRows<CommentIndex>();
  const [statusLogs, setStatusLogs, beginStatusLogs] = useLiveRows<StatusLog>();
  const [deployMap, setDeployMap] = useState<Map<string, TaskDeployment[]>>(new Map());
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [customFieldValues, setCustomFieldValues, beginCustomFieldValues] = useLiveRows<TaskCustomFieldValue>();
  const [taskTemplates, setTaskTemplates] = useState<TaskTemplate[]>([]);
  const [taskDependencies, setTaskDependencies, beginTaskDependencies] = useLiveRows<TaskDependency>();

  const refreshStatuses = useBoardRefresh(boardCollections.statuses, mapStatus, setStatuses);

  const refreshTags = useBoardRefresh(boardCollections.tags, mapTag, setTags);

  const refreshTaskSpecs = useBoardRefresh(boardCollections.task_specs, mapTaskSpec, setTaskSpecs, beginTaskSpecs);

  const refreshTaskChecks = useBoardRefresh(boardCollections.task_checks, mapTaskCheck, setTaskChecks, beginTaskChecks);

  const refreshTaskTodos = useBoardRefresh(boardCollections.task_todos, mapTaskTodo, setTaskTodos, beginTaskTodos);

  const refreshComments = useBoardRefresh(boardCollections.comments, mapCommentIndex, setComments, beginComments);

  const refreshStatusLogs = useBoardRefresh(boardCollections.status_logs, mapStatusLog, setStatusLogs, beginStatusLogs);

  const appendStatusLog = useCallback((log: StatusLog) => {
    setStatusLogs(prev => prev.some(l => l.id === log.id) ? prev : [...prev, log]);
  }, []);

  const refreshCustomFields = useBoardRefresh(boardCollections.custom_fields, mapCustomField, setCustomFields);

  const refreshCustomFieldValues = useBoardRefresh(boardCollections.task_custom_field_values, mapCustomFieldValue, setCustomFieldValues, beginCustomFieldValues);

  const refreshTaskTemplates = useBoardRefresh(boardCollections.task_templates, mapTaskTemplate, setTaskTemplates);

  const refreshTaskDependencies = useBoardRefresh(boardCollections.task_dependencies, mapTaskDependency, setTaskDependencies, beginTaskDependencies);

  // Startup and refresh may overlap. Each read keeps its own last task event
  // per ID. An older read cannot replace a newer published snapshot.
  const boardReads = useRef<Partial<Record<'startup' | 'refresh', BoardTaskChanges>>>({});
  const boardReadSequence = useRef(0);
  const publishedBoardRead = useRef(0);
  const beginBoardRead = useCallback<BeginBoardRead>(kind => {
    const changes: BoardTaskChanges = new Map();
    const sequence = ++boardReadSequence.current;
    boardReads.current[kind] = changes;
    const isCurrent = () => boardReads.current[kind] === changes;
    const finishRelations = kind === 'startup' ? [
      beginTaskSpecs(), beginTaskChecks(), beginTaskTodos(), beginComments(),
      beginStatusLogs(), beginCustomFieldValues(), beginTaskDependencies(),
    ] : [];
    const close = () => {
      if (!isCurrent()) return;
      delete boardReads.current[kind];
      finishRelations.forEach(finish => finish());
    };
    return {
      isCurrent,
      close,
      publish: (tasks, deployments) => {
        if (!isCurrent()) return;
        close();
        if (sequence < publishedBoardRead.current) return;
        publishedBoardRead.current = sequence;
        setDeployMap(deployments);
        setAllTasks(previous => {
          const next = applyBoardTaskChanges(tasks, changes);
          if (!next.some(task => task.attachmentSummaryKnown === false)) return next;
          const counts = new Map(previous.map(task => [task.id, task.attachmentCount]));
          return next.map(task => task.attachmentSummaryKnown === false
            ? { ...task, attachmentCount: counts.get(task.id) ?? task.attachmentCount } : task);
        });
      },
    };
  }, [beginTaskSpecs, beginTaskChecks, beginTaskTodos, beginComments, beginStatusLogs, beginCustomFieldValues, beginTaskDependencies]);

  const recordBoardTaskEvent = useCallback((event: BoardTaskEvent) => {
    for (const changes of Object.values(boardReads.current)) {
      if (event.kind === 'delete') {
        changes.set(event.id, null);
      } else {
        const previous = changes.get(event.task.id);
        changes.set(event.task.id, { task: event.task, inserted: event.kind === 'insert' || !!previous?.inserted });
      }
    }
  }, []);

  const refreshTasks = useCallback(async () => {
    const boardRead = beginBoardRead('refresh');
    const results = await Promise.all([
      fetchBoardRows(options => supabase.from('tasks').select('*', options)),
      fetchBoardRows(options => supabase.from('task_deployments').select('*', options)),
      USING_MOCK_BACKEND ? fetchBoardRows(options => supabase.from('task_attachments').select('id,task_id', options)) : Promise.resolve({ data: [], error: null }),
      USING_MOCK_BACKEND ? fetchBoardRows(options => supabase.from('comments').select('id,task_id', options).not('attachment_url', 'is', null)) : Promise.resolve({ data: [], error: null }),
      fetchBoardRows(options => supabase.from('task_tags').select('*', options)),
    ]);
    if (!boardRead.isCurrent()) return;
    const failure = results.find(result => result.error);
    if (failure) {
      boardRead.close();
      console.error('[LIVO] refreshTasks skipped:', failure.error);
      toast.error(i18n.t('common.loadFailed'));
      return;
    }
    const [{ data: taskRows }, { data: deployRows }, { data: attRows }, { data: commentAtts }, { data: taskTagRows }] = results;
    let mediaSummary:TaskAttachmentSummary|null=null;
    if(!USING_MOCK_BACKEND&&taskRows?.length)try{mediaSummary=await taskCommentClient.summary(taskRows.map(row=>row.id));}catch{/* Main task data remains usable; the summary is visibly unknown. */}
    if(!boardRead.isCurrent())return;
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
      (commentAtts || []).forEach(c => {
        attCounts.set(c.task_id, (attCounts.get(c.task_id) || 0) + 1);
      });
      const tagMap = new Map<string, string[]>();
      ((taskTagRows || []) as TaskTagRow[]).forEach(tt => {
        const arr = tagMap.get(tt.task_id) || [];
        arr.push(tt.tag_id);
        tagMap.set(tt.task_id, arr);
      });
      const fetched = taskRows.map(r => {
        const mapped = mapTask(r);
        return {
          ...mapped,
          deployments: dm.get(r.id) || [],
          commentCount: mediaSummary?.commentCounts[r.id] ?? mapped.commentCount,
          attachmentCount: mediaSummary?.counts[r.id] ?? (attCounts.get(r.id) || 0),
          attachmentSummaryKnown: USING_MOCK_BACKEND || Object.prototype.hasOwnProperty.call(mediaSummary?.counts||{},r.id),
          tagIds: tagMap.get(r.id) || mapped.tagIds || undefined,
        };
      });
      boardRead.publish(fetched, dm);
    }
    boardRead.close();
  }, [beginBoardRead]);

  return {
    // State + setters
    allTasks, setAllTasks,
    statuses, setStatuses,
    tags, setTags,
    taskSpecs, setTaskSpecs,
    taskChecks, setTaskChecks,
    taskTodos, setTaskTodos,
    comments, setComments,
    statusLogs, setStatusLogs,
    deployMap, setDeployMap,
    customFields, setCustomFields,
    customFieldValues, setCustomFieldValues,
    taskTemplates, setTaskTemplates,
    taskDependencies, setTaskDependencies,
    // Refresh functions
    refreshStatuses, refreshTags, refreshTaskSpecs, refreshTaskChecks, refreshTaskTodos,
    refreshComments, refreshStatusLogs, appendStatusLog, refreshCustomFields, refreshCustomFieldValues,
    refreshTaskTemplates, refreshTaskDependencies, refreshTasks, recordBoardTaskEvent, beginBoardRead,
  };
}
