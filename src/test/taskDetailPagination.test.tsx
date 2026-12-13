import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { useTaskAttachments } from '@/components/task-detail/hooks/useTaskAttachments';
import { fetchTaskActivityLogs } from '@/lib/activityLog';
import { requestQueries, actionQueries } from '@/lib/approvalQueries';
import { supabase } from '@/integrations/supabase/client';
import type { Task } from '@/types';

const db = vi.hoisted(() => ({
  rows: Array.from({ length: 1001 }, (_, n) => ({
    id: String(n).padStart(5, '0'), task_id: 'task-a', created_at: '2026-11-01', acted_at: '2026-11-01', status: 'pending',
    request_id: 'req-' + (n % 3),
  })),
  fail: false, pause: false, resume: undefined as (() => void) | undefined,
  from: vi.fn(),
}));
vi.mock('@/integrations/supabase/client', () => ({ USING_MOCK_BACKEND: false, supabase: {
  from: db.from,
  channel: () => { const c = { on: () => c, subscribe: () => c }; return c; },
  removeChannel: vi.fn(),
} }));
vi.mock('@/lib/workspaceQuota', () => ({ getWorkspaceStorageLimitBytes: async () => null as null }));
vi.mock('@/lib/taskCommentClient', () => ({ taskCommentClient: { summary: async () => ({ storageUsedBytes: 0 }) } }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key } }));

afterEach(() => cleanup());
beforeEach(() => {
  db.fail = db.pause = false;
  db.resume = undefined;
  db.from.mockReset().mockImplementation(() => {
    let cursor = '', size = 1000;
    let rows = db.rows;
    const query = {
      select: () => query,
      eq: (key: keyof typeof db.rows[number], value: string) => { rows = rows.filter(row => row[key] === value); return query; },
      in: (key: keyof typeof db.rows[number], values: string[]) => { rows = rows.filter(row => values.includes(row[key])); return query; },
      gt: (_: string, id: string) => { cursor = id; return query; },
      limit: (n: number) => { size = Math.min(1000, n); return query; },
      order: () => query,
      then: async (resolve: (v: unknown) => unknown) => {
        if (cursor && db.fail) return resolve({ data: null, error: { message: 'partial' } });
        if (cursor && db.pause) {
          db.pause = false;
          await new Promise<void>(resume => { db.resume = resume; });
        }
        return resolve({ data: rows.filter(row => row.id > cursor).slice(0, size), count: rows.length, error: null });
      },
    };
    return query;
  });
});

const args = (id: string) => ({ task: { id } as Task, currentMemberId: 'member', allTasks: [] as Task[], setAllTasks: vi.fn() });
describe('selected task queries', () => {
  it('loads all attachment ids, handles interrupted reads and supports retry', async () => {
    db.fail = true;
    const { result } = renderHook(() => useTaskAttachments(args('task-a')));
    await waitFor(() => expect(result.current.attachmentStatus).toBe('error'));
    expect(result.current.attachments).toEqual([]);
    db.fail = false;
    await act(async () => { await result.current.loadAttachments('task-a'); });
    expect(result.current.attachments.map(row => row.id)).toEqual(db.rows.map(row => row.id));
  });

  it('ignores a delayed page when switching cards', async () => {
    db.pause = true;
    const { result, rerender } = renderHook((id: string) => useTaskAttachments(args(id)), { initialProps: 'task-a' });
    await waitFor(() => expect(db.resume).toBeTypeOf('function'));
    rerender('task-b');
    await waitFor(() => expect(result.current.attachmentStatus).toBe('ready'));
    await act(async () => { db.resume?.(); });
    expect(result.current.attachments).toEqual([]);
  });

  it('includes the last activity and distinguishes read failure from an empty history', async () => {
    expect((await fetchTaskActivityLogs('task-a')).map(row => row.id)).toEqual(db.rows.map(row => row.id));
    db.fail = true;
    await expect(fetchTaskActivityLogs('task-a')).rejects.toThrow();
  });

  it('paginates pending and task approvals and batches history by request', async () => {
    const pending = await requestQueries.fetchPending(supabase);
    expect(pending.data?.map(row => row.id)).toEqual(db.rows.map(row => row.id));
    const task = await requestQueries.fetchByTask(supabase, 'task-a');
    expect(task.data?.map(row => row.id)).toEqual(db.rows.map(row => row.id));
    db.from.mockClear();
    const actions = await actionQueries.fetchByRequests(supabase, ['req-0', 'req-1', 'req-2']);
    expect(actions.map(row => row.id)).toEqual(db.rows.map(row => row.id));
    expect(db.from).toHaveBeenCalledTimes(2); // 1,000 rows and the final action
  });
});
