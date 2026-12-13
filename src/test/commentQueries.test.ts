// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { fetchComments, fetchCommentIndex } from '../lib/commentQueries';
import type { supabase } from '@/integrations/supabase/client';

const fixture = (total: number, cap = 97) => {
  const rows = Array.from({ length: total }, (_, n) => ({
    id: 'c-' + String(n).padStart(5, '0'), task_id: 'visible', content: 'Example ' + n,
    user_id: 'member', created_at: '2026-10-05',
  }));
  const fields = vi.fn();
  let failLater = false;
  let countDelta = 0;
  let hasCount = true;
  const db = {
    from: () => {
      let cursor = '', selected = '', task = '';
      const builder = {
        select: (columns: string) => { fields(columns); selected = columns; return builder; },
        order: (key: string) => { expect(key).toBe('id'); return builder; },
        eq: (key: string, id: string) => { expect(key).toBe('task_id'); task = id; return builder; },
        limit: () => builder,
        gt: (key: string, value: string) => { expect(key).toBe('id'); cursor = value; return builder; },
        then: (resolve: (v: unknown) => unknown) => {
          if (cursor && failLater) return resolve({ data: null, error: { message: 'connection lost' } });
          const visible = rows.filter(row => selected !== '*' || row.task_id === task);
          return resolve({
            data: visible.filter(row => row.id > cursor).slice(0, cap),
            count: hasCount ? visible.length + countDelta : null, error: null,
          });
        },
      };
      return builder;
    },
  } as unknown as typeof supabase;
  return { db, fields, rows, fail: () => { failLater = true; }, drift: () => { countDelta++; }, noCount: () => { hasCount = false; } };
};
describe('comment loading beyond the API row limit', () => {
  it('loads metadata only for member statistics and reads bodies for the requested task only', async () => {
    const { db, fields, rows } = fixture(2501);
    rows.push({ ...rows[0], id: 'slack-new-comment' }, { ...rows[0], id: 'z', task_id: 'different' });
    const index = await fetchCommentIndex(db);
    expect(index.data).toHaveLength(2503);
    expect(fields.mock.calls.every(([columns]) => columns === 'id,task_id,user_id,created_at')).toBe(true);
    const result = await fetchComments(db, 'visible');
    expect(result.error).toBeNull();
    expect(result.data).toEqual(rows.slice(0, -1));
    expect(result.data?.at(-1)?.id).toBe('slack-new-comment');
  });

  it('does not replace a complete cache with a partial result when a later page fails', async () => {
    const { db, fail } = fixture(1001);
    fail();
    expect(await fetchComments(db, 'visible')).toEqual({ data: null, error: { message: 'connection lost' } });
  });

  it('reads to exhaustion when no count was supplied', async () => {
    const { db, rows, noCount } = fixture(1001);
    noCount();
    expect(await fetchComments(db, 'visible')).toEqual({ data: rows, error: null });
  });

  it('does not silently accept missing rows when counts remain inconsistent', async () => {
    const { db, drift } = fixture(999);
    drift();
    expect(await fetchComments(db, 'visible')).toMatchObject({ data: null, error: { message: expect.any(String) } });
  });
});
