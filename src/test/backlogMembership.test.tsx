import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import type { Task } from '@/types';
import type { Sprint } from '@/context/SprintContext';
import { mapTask, type TaskRow } from '@/context/mappers';

const state = vi.hoisted(() => ({
  tasks: [] as Task[], sprint: null as Sprint | null, setTasks: null as null | ((next: (tasks: Task[]) => Task[]) => void),
  start: vi.fn<(name: string, ids?: string[], all?: boolean) => Promise<boolean>>(), refresh: vi.fn(), active: vi.fn(), write: vi.fn(), error: vi.fn(),
  rows: [] as TaskRow[], saves: [] as { values: object; ids: string[] }[],
}));
const statuses = [{ id: 'open', name: 'Open', color: '#888', isDone: false }, { id: 'done', name: 'Done', color: '#080', isDone: true }];
const projects = [{ id: 'p', name: 'Example', isArchived: false }, { id: 'old', name: 'Old', isArchived: true }];
const users = [{ id: 'mei', name: 'Mei', avatar: 'M', color: '#008', isActive: true }];
const running: Sprint = { id: 'sprint-1', name: 'Week 1', startedAt: '2026-12-27T03:00:00Z', completedAt: null, completedCount: 0, pendingCount: 0, isActive: true };
const task = (id: string, more: Partial<Task> = {}): Task => ({ id, taskKey: id.toUpperCase(), title: `Task ${id}`, projectId: 'p', statusId: 'open', priority: 'medium', creatorId: 'mei', createdAt: '2026-12-01T00:00:00Z', sortOrder: 0, commentCount: 0, attachmentCount: 0, deployments: [], ...more });

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: object) => key + (values ? ` ${JSON.stringify(values)}` : ''), i18n: { language: 'en' } }) }));
vi.mock('sonner', () => ({ toast: { error: state.error } }));
// The source predicate, changed rows, and UI state are independent.
vi.mock('@/integrations/supabase/client', () => ({
  supabase: { from: (table: string) => {
    if (table === 'sprints') return {
      select: () => ({ eq: (id: string, value: string) => ({
        eq: (active: string, yes: boolean) => ({
          maybeSingle: () => state.active(id, value, active, yes),
        }),
      }) }),
    };
    if (table !== 'tasks') throw new Error('Unexpected table');
    return {
      select: () => ({ in: (_column: string, ids: string[]) => state.refresh(ids) }),
      update: (values: Pick<TaskRow, 'sprint_id'>) => ({
        in: (column: string, ids: string[]) => {
          const guard = (op: string) => (field: string, source: string | null) => ({
            select: (fields: string) => {
              const expected = values.sprint_id === null ? running.id : null;
              if (column !== 'id' || field !== 'sprint_id' || fields !== 'id,sprint_id' ||
                op !== (expected === null ? 'is' : 'eq') || source !== expected) throw new Error('Unsafe task update');
              state.saves.push({ values, ids });
              return state.write(values, ids, source);
            },
          });
          return { is: guard('is'), eq: guard('eq') };
        },
      }),
    };
  } },
}));

type Drag = { active: { id: string }; over: { id: string } };
let drag: { onDragStart: (event: Drag) => void; onDragEnd: (event: Drag) => void };
vi.mock('@dnd-kit/core', async importOriginal => ({
  ...await importOriginal<typeof import('@dnd-kit/core')>(),
  DndContext: (props: typeof drag & { children: React.ReactNode }) => {
    drag = props;
    return props.children;
  },
}));
function drop(id: string, zone: 'backlog-zone' | 'sprint-zone') {
  const event = { active: { id }, over: { id: zone } };
  act(() => { drag.onDragStart(event); drag.onDragEnd(event); });
}

vi.mock('@/context/UIContext', () => ({ useUIContext: () => ({ setSelectedTask: vi.fn() }) }));
vi.mock('@/context/AuthContext', () => ({ useAuthContext: () => ({ currentMemberId: 'mei' }) }));
vi.mock('@/context/MemberContext', () => ({ useMemberContext: () => ({ users }) }));
vi.mock('@/context/ProjectContext', () => ({ useProjectContext: () => ({ allProjects: projects, selectedProjectId: null as string | null }) }));
vi.mock('@/context/TaskContext', () => ({ useTaskContext: () => ({ allTasks: state.tasks, statuses, refreshTasks: state.refresh, setAllTasks: (next: (tasks: Task[]) => Task[]) => state.setTasks!(next) }) }));
vi.mock('@/context/SprintContext', () => ({ useSprintContext: () => ({ sprintActive: !!state.sprint, currentSprint: state.sprint, getDefaultSprintName: () => 'Week 2', startSprint: state.start, completeSprint: vi.fn(), commandState: { busy: false, unresolved: false } }) }));
vi.mock('@/hooks/useProjectScope', () => ({ useProjectScope: () => ({ inScope: () => true, projectIds: null as Set<string> | null }), useScopedProjectFilter: () => {} }));
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));
vi.mock('@/lib/activityLog', () => ({ logActivity: vi.fn() }));
vi.mock('@/components/board/BoardFilterChips', () => ({ default: (): null => null }));

import { useSprintMembership } from '@/hooks/useSprintMembership';
import BacklogView from '@/components/BacklogView';

/** Keeps the tasks in a state of its own, the way the app does. */
function Backlog() {
  const [tasks, setTasks] = useState(state.tasks);
  state.tasks = tasks; state.setTasks = next => setTasks(next);
  return <BacklogView />;
}
const tick = (title: string) => fireEvent.click(screen.getByText(title).closest('.cursor-pointer')!.querySelector('[role=checkbox]')!);

beforeEach(() => {
  state.sprint = running; state.saves = [];
  state.start.mockReset().mockResolvedValue(true);
  state.error.mockReset();
  state.active.mockReset().mockResolvedValue({ data: { id: running.id }, error: null });
  state.refresh.mockReset().mockImplementation(async (ids: string[]) => ({
    data: state.rows.filter(row => ids.includes(row.id)), error: null,
  }));
  state.write.mockReset().mockImplementation(async (values: Pick<TaskRow, 'sprint_id'>, ids: string[], source: string | null) => {
    const changed = state.rows.filter(row => ids.includes(row.id) && row.sprint_id === source);
    for (const row of changed) row.sprint_id = values.sprint_id;
    return { data: changed.map(({ id, sprint_id }) => ({ id, sprint_id })), error: null };
  });
});
afterEach(cleanup);

const open = () => {
  state.tasks = state.rows.map(mapTask);
  return render(<Backlog />);
};

function start(sprintId: string | null) {
  state.rows = ['a', 'b', 'c'].map(id => {
    const item = task(id);
    return {
      id, title: item.title, task_key: item.taskKey, project_id: item.projectId,
      status_id: item.statusId, priority: item.priority, creator_id: item.creatorId,
      created_at: item.createdAt, sort_order: item.sortOrder, comment_count: item.commentCount,
      sprint_id: sprintId,
    } as TaskRow;
  });
  return open();
}

function button(id: string, action: string) {
  const row = screen.getByText('Task ' + id).closest<HTMLElement>('.cursor-pointer')!;
  return within(row).getByRole('button', { name: action });
}

async function reload(unmount: () => void, ids: string[], sprintId: string | null) {
  await waitFor(() => expect(state.saves).toEqual([{ values: { sprint_id: sprintId }, ids }]));
  expect(state.error).not.toHaveBeenCalled();
  unmount();
  open();
  // The reverse action belongs to the destination. Untouched tasks stay in their original section.
  for (const id of ['a', 'b', 'c']) {
    const inSprint = ids.includes(id) ? !!sprintId : !sprintId;
    expect(button(id, inSprint ? 'backlog.moveToBacklog' : 'backlog.moveToSprint')).toBeEnabled();
  }
}

describe('backlog membership after a fresh read', () => {
  it('keeps one task in the sprint after reloading', async () => {
    const { unmount } = start(null);
    fireEvent.click(button('a', 'backlog.moveToSprint'));
    await reload(unmount, ['a'], running.id);
  });

  it('keeps one task in the backlog after reloading', async () => {
    const { unmount } = start(running.id);
    fireEvent.click(button('a', 'backlog.moveToBacklog'));
    await reload(unmount, ['a'], null);
  });

  it('keeps the selected tasks in the sprint after reloading', async () => {
    const { unmount } = start(null);
    tick('Task a'); tick('Task b');
    fireEvent.click(screen.getByRole('button', { name: 'backlog.batchMoveToSprint' }));
    await reload(unmount, ['a', 'b'], running.id);
  });

  it('keeps the selected tasks in the backlog after reloading', async () => {
    const { unmount } = start(running.id);
    tick('Task a'); tick('Task b');
    fireEvent.click(screen.getByRole('button', { name: 'backlog.batchMoveToBacklog' }));
    await reload(unmount, ['a', 'b'], null);
  });
});

describe('membership guards and readback', () => {
  it.each([null, running.id])('drops only across zones from %s and persists on the board', async from => {
    const { unmount } = start(from);
    drop('a', from ? 'sprint-zone' : 'backlog-zone');
    expect(state.active).not.toHaveBeenCalled();
    drop('a', from ? 'backlog-zone' : 'sprint-zone');
    await reload(unmount, ['a'], from ? null : running.id);
    expect(state.active).toHaveBeenCalledWith('id', running.id, 'is_active', true);
  });

  it('cannot move without a current sprint', () => {
    state.sprint = null;
    start(null);
    tick('Task a');
    expect(screen.queryByText('backlog.moveToSprint')).toBeNull();
    expect(screen.queryByText('backlog.batchMoveToSprint')).toBeNull();
    drop('a', 'sprint-zone');
    expect(state.active).not.toHaveBeenCalled();
    expect(state.saves).toHaveLength(0);
  });

  it('serializes even a second click and drop before the first reply', async () => {
    let finish!: () => void;
    state.write.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ data: [{ id: 'a', sprint_id: running.id }], error: null });
    }));
    start(null);
    const first = button('a', 'backlog.moveToSprint');
    fireEvent.click(first);
    fireEvent.click(first);
    drop('b', 'sprint-zone');
    await waitFor(() => expect(state.saves).toHaveLength(1));
    expect(button('c', 'backlog.moveToSprint')).toBeDisabled();
    act(() => state.setTasks!(prev => prev.map(t => t.id === 'a' ? { ...t, title: 'Edited in parallel' } : t)));
    await act(async () => finish());
    expect(state.tasks[0]).toMatchObject({ title: 'Edited in parallel', sprintId: running.id });
    expect(state.saves).toHaveLength(1);
    expect(button('c', 'backlog.moveToSprint')).toBeEnabled();
  });

  it.each([null, running.id])('does not claim a task moved elsewhere after rendering from %s', async from => {
    start(from);
    state.rows[0].sprint_id = 'different';
    fireEvent.click(button('a', from ? 'backlog.moveToBacklog' : 'backlog.moveToSprint'));
    await waitFor(() => expect(state.error).toHaveBeenCalledTimes(1));
    expect(state.rows[0].sprint_id).toBe('different');
    expect(state.tasks[0].sprintId).toBe('different');
  });

  it.each([null, running.id])('rejects a closed sprint before moving from %s', async from => {
    state.active.mockResolvedValueOnce({ data: null, error: null });
    start(from);
    fireEvent.click(button('a', from ? 'backlog.moveToBacklog' : 'backlog.moveToSprint'));
    await waitFor(() => expect(state.error).toHaveBeenCalledTimes(1));
    expect(state.write).not.toHaveBeenCalled();
  });

  it('keeps only confirmed moves if a partial write and its refresh fail', async () => {
    start(null);
    tick('Task a'); tick('Task b');
    state.write.mockResolvedValueOnce({ data: [{ id: 'a', sprint_id: running.id }], error: null });
    state.refresh.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'backlog.batchMoveToSprint' }));
    await waitFor(() => expect(button('a', 'backlog.moveToBacklog')).toBeEnabled());
    expect(state.tasks.map(t => t.sprintId)).toEqual([running.id, undefined, undefined]);
    expect(state.error).toHaveBeenCalledTimes(1);
    expect(state.refresh).toHaveBeenCalledWith(['a', 'b']);
    expect(screen.queryByText('backlog.batchMoveToBacklog')).toBeNull();
    expect(screen.getByText('backlog.batchMoveToSprint')).toBeEnabled();
  });

  it.each([
    { data: [{ id: 'a', sprint_id: running.id }, { id: 'a', sprint_id: running.id }], error: null },
    { data: [{ id: 'c', sprint_id: running.id }, { id: 'a', sprint_id: running.id }], error: null },
    { data: [{ id: 'b', sprint_id: null }, { id: 'a', sprint_id: running.id }], error: null },
    { data: null, error: { message: 'permission denied' } },
    { data: null, error: { message: 'sprint_conflict' } },
  ])('rejects misleading rows or a denied update %#', async result => {
    start(null);
    state.write.mockResolvedValueOnce(result);
    state.refresh.mockResolvedValueOnce({ data: null, error: { message: 'read failed' } });
    tick('Task a'); tick('Task b');
    fireEvent.click(screen.getByRole('button', { name: 'backlog.batchMoveToSprint' }));
    await waitFor(() => expect(state.error).toHaveBeenCalledTimes(1));
    expect(state.tasks.every(t => !t.sprintId)).toBe(true);
    expect(button('b', 'backlog.moveToSprint')).toBeEnabled();
  });

  it('reads only membership after a lost reply, preserving newer fields and sprint changes', async () => {
    start(null);
    state.write.mockRejectedValueOnce(new Error('lost'));
    state.refresh.mockImplementationOnce(async () => {
      state.setTasks!(prev => prev.map(t => ({ ...t, title: 'New ' + t.id, sprintId: t.id === 'b' ? 'other' : undefined })));
      return { data: state.rows.map(row => ({ ...row, sprint_id: running.id })), error: null };
    });
    for (const id of ['a', 'b', 'c']) tick('Task ' + id);
    fireEvent.click(screen.getByRole('button', { name: 'backlog.batchMoveToSprint' }));
    await waitFor(() => expect(state.tasks[0].title).toBe('New a'));
    expect(state.tasks.map(t => t.sprintId)).toEqual([running.id, 'other', running.id]);
    expect(state.write).toHaveBeenCalledTimes(1);
    expect(state.error).toHaveBeenCalledTimes(1);
  });

  it('keeps a completed batch if the next batch and its readback are lost', async () => {
    let tasks = Array.from({ length: 101 }, (_, i) => task(String(i)));
    state.setTasks = apply => { tasks = apply(tasks); };
    state.write.mockImplementationOnce(async (_, ids: string[]) => ({
      data: ids.map(id => ({ id, sprint_id: running.id })), error: null,
    })).mockRejectedValueOnce(new Error('lost'));
    state.refresh.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useSprintMembership());
    const ids = tasks.map(task => task.id);
    await act(async () => {
      const saved = await result.current.move([...ids, ids[0]], running.id);
      expect([...saved]).toEqual(ids.slice(0, 100));
    });
    expect(state.saves.map(s => s.ids.length)).toEqual([100, 1]);
    expect(state.refresh).toHaveBeenCalledWith(['100']);
    expect(tasks.filter(t => t.sprintId === running.id)).toHaveLength(100);
    expect(tasks[100].sprintId).toBeUndefined();
    expect(state.error).toHaveBeenCalledTimes(1);
    expect(result.current.moving).toBe(false);
  });

  it.each(['write', 'readback'])('ignores a late %s after the sprint has ended', async phase => {
    let tasks = [task('a')];
    state.setTasks = apply => { tasks = apply(tasks); };
    let release!: () => void;
    const delayed = new Promise(resolve => {
      release = () => resolve({ data: [{ id: 'a', sprint_id: running.id }], error: null });
    });
    if (phase === 'write') state.write.mockReturnValueOnce(delayed);
    else {
      state.write.mockRejectedValueOnce(new Error('lost reply'));
      state.refresh.mockReturnValueOnce(delayed);
    }
    const { result, rerender } = renderHook(() => useSprintMembership());
    let pending!: Promise<Set<string>>;
    await act(async () => { pending = result.current.move(['a'], running.id); });
    expect(phase === 'write' ? state.write : state.refresh).toHaveBeenCalledTimes(1);
    state.sprint = phase === 'write' ? null : { ...running, id: 'replacement' };
    rerender();
    await act(async () => {
      release();
      expect((await pending).size).toBe(0);
    });
    expect(tasks[0].sprintId).toBeUndefined();
    expect(state.write).toHaveBeenCalledTimes(1);
    expect(state.refresh).toHaveBeenCalledTimes(phase === 'write' ? 0 : 1);
    expect(result.current.moving).toBe(false);
  });

  it('reconciles 100 uncertain moves without exceeding the workspace query budget', async () => {
    let tasks = Array.from({ length: 100 }, (_, i) => task(String(i)));
    const ids = tasks.map(t => t.id);
    state.setTasks = apply => { tasks = apply(tasks); };
    state.write.mockRejectedValueOnce(new Error('lost reply'));
    state.refresh.mockImplementation(async (part: string[]) => {
      if (part.length + 1 > 100) throw new Error('too many bound parameters');
      return { data: part.map(id => ({ id, sprint_id: running.id })), error: null };
    });
    const { result } = renderHook(() => useSprintMembership());
    await act(async () => { await result.current.move(ids, running.id); });
    expect(state.write).toHaveBeenCalledTimes(1);
    expect(state.refresh.mock.calls.flatMap(([part]) => part)).toEqual(ids);
    expect(tasks.every(t => t.sprintId === running.id)).toBe(true);
  });

  it('never writes to a sprint replaced during the active sprint check', async () => {
    let release!: () => void;
    state.active.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ data: { id: running.id }, error: null });
    }));
    const view = start(null);
    fireEvent.click(button('a', 'backlog.moveToSprint'));
    state.sprint = { ...running, id: 'replacement' };
    view.rerender(<Backlog />);
    await act(async () => release());
    expect(state.write).not.toHaveBeenCalled();
    expect(state.error).toHaveBeenCalledTimes(1);
  });
});
