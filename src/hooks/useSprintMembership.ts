import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { supabase } from '@/integrations/supabase/client';
import { useSprintContext } from '@/context/SprintContext';
import { useTaskContext } from '@/context/TaskContext';

/** Self-hosted installations carry the ids in the address, so one request holds a limited number. */
const AT_ONCE = 100;
// SELECT also binds the workspace on D1. Leave room as in sprint lifecycle reads.
const READ_AT_ONCE = 90;

type Membership = { id: string; sprint_id: string | null };

function validRows(rows: Membership[] | null, batch: string[]): rows is Membership[] {
  const expected = new Set(batch);
  return Array.isArray(rows) && rows.every(row => row && expected.delete(row.id) &&
    (row.sprint_id === null || (typeof row.sprint_id === 'string' && row.sprint_id.length > 0)));
}

/** Only acknowledge a move when the write returned that task at its destination. */
export function useSprintMembership() {
  const { t } = useTranslation();
  const { setAllTasks } = useTaskContext();
  const { currentSprint } = useSprintContext();
  const active = currentSprint?.id;
  const live = useRef(active);
  useLayoutEffect(() => {
    live.current = active;
    return () => { live.current = undefined; };
  }, [active]);
  const busy = useRef(false);
  const [moving, setMoving] = useState(false);

  const move = useCallback(async (taskIds: string[], sprintId: string | null) => {
    const ids = [...new Set(taskIds)];
    const saved = new Set<string>();
    if (busy.current || !ids.length || !active || (sprintId !== null && sprintId !== active)) return saved;
    const origin = sprintId === null ? active : null;
    // Never replace an entire task (or undo a newer realtime change) to reconcile membership.
    function publish(rows: Membership[]) {
      const read = new Map(rows.map(row => [row.id, row.sprint_id]));
      setAllTasks(prev => {
        // A queued updater may run after a sprint completion has returned tasks to the backlog.
        if (live.current !== active) return prev;
        return prev.map(task => read.has(task.id) && (task.sprintId ?? null) === origin
          ? { ...task, sprintId: read.get(task.id) ?? undefined } : task);
      });
    }

    busy.current = true;
    setMoving(true);
    try {
      for (let from = 0; from < ids.length; from += AT_ONCE) {
        const batch = ids.slice(from, from + AT_ONCE);
        let conflict = false;
        try {
          const check = await supabase.from('sprints').select('id').eq('id', active).eq('is_active', true).maybeSingle();
          if (check.error || check.data?.id !== active || active !== live.current) {
            conflict = !check.error;
          } else {
            const write = supabase.from('tasks').update({ sprint_id: sprintId }).in('id', batch);
            const guarded = origin === null ? write.is('sprint_id', null) : write.eq('sprint_id', origin);
            const { data, error } = await guarded.select('id,sprint_id');
            if (live.current !== active) {
              toast.error(t('sprint.errors.sprint_conflict'));
              break;
            }
            conflict = !!error?.message.includes('sprint_conflict');
            if (!error && validRows(data, batch) && data.every(row => row.sprint_id === sprintId)) {
              publish(data);
              for (const row of data) saved.add(row.id);
              if (data.length === batch.length) continue;
            }
          }
        } catch {
          // The server may already have committed. Read the affected membership without replaying.
        }
        toast.error(t(conflict ? 'sprint.errors.sprint_conflict' : 'sprint.moveTasksFailed', { count: ids.length - saved.size }));
        try {
          for (let i = 0; i < batch.length && live.current === active; i += READ_AT_ONCE) {
            const idsToRead = batch.slice(i, i + READ_AT_ONCE);
            const { data, error } = await supabase.from('tasks').select('id,sprint_id').in('id', idsToRead);
            if (live.current !== active) break;
            if (!error && validRows(data, idsToRead)) publish(data);
          }
        } catch {
          // Keep confirmed writes. No optimistic changes to roll back if this read also failed.
        }
        break;
      }
      return saved;
    } finally {
      busy.current = false;
      setMoving(false);
    }
  }, [active, setAllTasks, t]);

  return { move, moving };
}
