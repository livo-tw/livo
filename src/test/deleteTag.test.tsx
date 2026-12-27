import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Task } from '@/types';
const state = vi.hoisted(() => ({ deletes: [] as string[], denied: false, error: vi.fn(), success: vi.fn() }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('sonner', () => ({ toast: { success: state.success, error: state.error } }));
vi.mock('@/lib/activityLog', () => ({ logActivity: vi.fn() }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { from: (table: string) => ({
  select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null as null, error: null as null }) }) }),
  delete: () => ({ eq: async (column: string, id: string) => { state.deletes.push(`${table}.${column}=${id}`); return { error: state.denied ? { message: 'denied' } : null }; } }),
}) } }));
import { useTaskSidebarFields } from '@/components/task-detail/hooks/useTaskSidebarFields';

const task = (id: string, tagIds?: string[]) => ({ id, taskKey: id, tagIds }) as Task;
const remove = async () => {
  let tasks = [task('t1', ['old']), task('t2', ['old', 'kept']), task('t3', ['kept']), task('t4')];
  const setAllTasks = vi.fn(next => { tasks = typeof next === 'function' ? next(tasks) : next; }), setSelectedTask = vi.fn();
  const { result } = renderHook(() => useTaskSidebarFields({ task: tasks[0], currentMemberId: 'me', users: [], tags: [{ id: 'old', name: 'Old', color: '#000' }], allTasks: tasks,
    setAllTasks, setSelectedTask, refreshTags: vi.fn(), getFieldLocker: () => undefined, trackPresence: vi.fn(), confirm: vi.fn(async () => true) }));
  await act(async () => {});
  await act(async () => result.current.deleteTag('old'));
  return { tasks: tasks.map(item => item.tagIds), setSelectedTask };
};
beforeEach(() => { vi.clearAllMocks(); state.deletes = []; state.denied = false; });
afterEach(cleanup);

it('deletes a tag in one step, and every task on the screen loses it', async () => {
  const { tasks, setSelectedTask } = await remove();
  expect(state.deletes).toEqual(['tags.id=old']);
  expect(tasks).toEqual([undefined, ['kept'], ['kept'], undefined]);
  expect(setSelectedTask).toHaveBeenCalledWith(expect.objectContaining({ id: 't1', tagIds: undefined }));
});
it('changes nothing when the server refuses', async () => {
  state.denied = true;
  const { tasks } = await remove();
  expect(tasks[0]).toEqual(['old']);
  expect(state.error).toHaveBeenCalledOnce();
  expect(state.success).not.toHaveBeenCalled();
});
