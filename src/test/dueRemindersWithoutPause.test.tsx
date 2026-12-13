import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '@/types';
const api = vi.hoisted(() => ({ insert: vi.fn(), lookupError: false, existing: [] as { task_id: string }[], preferences: vi.fn() }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { from: vi.fn((table: string) => {
  if (table !== 'notifications') throw new Error('Only notification queries are expected');
  const rows = api.existing.map((row, i) => ({ ...row, id: String(i).padStart(6, '0') }));
  let cursor = '', limit = 500;
  const query = {
    select: () => query, eq: () => query, gte: () => query, order: () => query,
    limit: (n: number) => { limit = n; return query; },
    gt: (_: string, id: string) => { cursor = id; return query; },
    then: (resolve: (result: unknown) => void) => resolve({
      data: rows.filter(r => r.id > cursor).slice(0, limit), count: rows.length,
      error: api.lookupError ? { message: 'offline' } : null,
    }),
    insert: api.insert,
  };
  return query;
}) } }));
vi.mock('@/lib/taskPlanning/client', () => ({ listTaskReminderPreferences: api.preferences }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@/lib/reportGenerator', () => ({ generateReportContent: vi.fn() }));
import { useSideEffects } from '@/context/hooks/useSideEffects';

beforeEach(() => {
  vi.clearAllMocks(); vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 9, 6, 0, 0));
  api.lookupError = false; api.existing = []; api.insert.mockResolvedValue({ error: null });
  api.preferences.mockResolvedValue([{ task_id: 'assigned', snoozed_until: '2099-01-01T00:00:00Z' }, { task_id: 'reviewed', snoozed_until: '2099-01-01T00:00:00Z' }]);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });
const tasks = [
  { id: 'assigned', title: 'Example implementation', dueDate: '2026-10-07', assigneeId: 'member-example' },
  { id: 'reviewed', title: 'Example review', dueDate: '2026-10-07', reviewerId: 'member-example' },
  { id: 'unrelated', title: 'Other member work', dueDate: '2026-10-07', assigneeId: 'someone-else' },
  { id: 'later', title: 'Later work', dueDate: '2026-10-08', assigneeId: 'member-example' },
] as Task[];
describe('automatic due reminders after removing personal pauses', () => {
  it('uses the deadline and responsibility while ignoring stored pause preferences', async () => {
    renderHook(() => useSideEffects('member-example', tasks, []));
    await act(async () => vi.runAllTimersAsync());
    expect(api.insert).toHaveBeenCalledTimes(1);
    expect(api.insert.mock.calls[0][0].map((row: { task_id: string }) => row.task_id)).toEqual(['assigned', 'reviewed']);
    expect(api.preferences).not.toHaveBeenCalled();
  });
  it('keeps same-day notification deduplication', async () => {
    api.existing = [{ task_id: 'assigned' }];
    renderHook(() => useSideEffects('member-example', tasks, []));
    await act(async () => vi.runAllTimersAsync());
    expect(api.insert.mock.calls[0][0].map((row: { task_id: string }) => row.task_id)).toEqual(['reviewed']);
    expect(api.preferences).not.toHaveBeenCalled();
  });
  it('reads all dedupe pages before acting', async () => {
    api.existing = Array.from({ length: 1_000 }, (_, i) => ({ task_id: 'other-' + i }));
    api.existing.push({ task_id: 'assigned' });
    renderHook(() => useSideEffects('member-example', tasks, []));
    await act(async () => vi.runAllTimersAsync());
    expect(api.insert.mock.calls[0][0].map((row: { task_id: string }) => row.task_id)).toEqual(['reviewed']);
  });
  it('does not treat an unsuccessful dedupe read as empty', async () => {
    api.lookupError = true;
    renderHook(() => useSideEffects('member-example', tasks, []));
    await act(async () => vi.runAllTimersAsync());
    expect(api.insert).not.toHaveBeenCalled();
  });
});
