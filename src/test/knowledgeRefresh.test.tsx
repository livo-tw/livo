import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useKnowledgeBase } from '@/hooks/useKnowledgeBase';

const fixture = vi.hoisted(() => ({ from: vi.fn(), removeChannel: vi.fn() }));
vi.mock('@/integrations/supabase/knowledgeClient', () => ({
  knowledgeClient: { ...fixture, channel: () => ({ on() { return this; }, subscribe() { return this; } }) },
}));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const actor = { id: 'reader', role: 'member', is_active: true };
function install(cap = 1000) {
  const reads: string[] = [];
  const rows = {
    kb_pages: Array.from({ length: 501 }, (_, i) => ({ id: 'doc' + String(i).padStart(4, '0'), title: 'Page',
      parent_id: null as null, project_id: null as null, admin_only: false, body: 'Large text', version: 1, updated_at: '2026-01-01' })),
    kb_comments: [{ id: 'remark', body: 'private', updated_at: '1', created_at: '1' }],
    kb_revisions: [{ id: 'rev', version: 1, body: 'private' }],
    kb_attachments: Array.from({ length: 1001 }, (_, i) => ({ id: String(i).padStart(4, '0'), created_at: '1' })),
  };
  fixture.from.mockImplementation((table: keyof typeof rows) => {
    let count = false;
    let cols = '*', cursor = '', max = 1000, ids: string[] | undefined;
    const query = {
      select(c: string, options?: { count?: string }) { count = options?.count === 'exact'; cols = c; return this; }, order() { return this; }, eq() { return this; },
      limit(n: number) { max = n; return this; }, gt(_: string, id: string) { cursor = id; return this; },
      in(_: string, values: string[]) { ids = values; return this; },
      then(resolve: (data: unknown) => void) {
        const data = rows[table].filter(r => r.id > cursor && (!ids || ids.includes(r.id))).slice(0, Math.min(cap, max))
          .map(r => Object.fromEntries(Object.entries(r).filter(([name]) => cols === '*' || cols.split(',').includes(name))));
        reads.push(table + ':' + cols + ':' + data.length);
        resolve({ data, error: null, count: count ? rows[table].length : null });
      },
    };
    return query;
  });
  return { reads, rows };
}

it('pages equally dated attachments, checks access on focus without transferring unchanged bodies, and drops revoked content', async () => {
  const { rows, reads } = install();
  const { result, unmount } = renderHook(() => useKnowledgeBase('doc0000', actor));
  await waitFor(() => expect(result.current.comments).toHaveLength(1));
  expect(result.current.attachments.map(a => a.id)).toEqual(rows.kb_attachments.map(a => a.id));
  reads.length = 0;
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(reads.filter(r => r.startsWith('kb_pages:'))).toHaveLength(2);
  expect(reads.some(r => r.includes(':*:') || r.includes('body'))).toBe(false);
  expect(result.current.pages[500].body).toBe('Large text');
  rows.kb_pages[500].version++;
  rows.kb_pages[500].body = 'Changes';
  rows.kb_comments[0].updated_at = '2';
  rows.kb_comments[0].body = 'Edit';
  await act(async () => { window.dispatchEvent(new Event('online')); });
  await waitFor(() => expect(result.current.pages[500].body).toBe('Changes'));
  await waitFor(() => expect(result.current.comments[0]?.body).toBe('Edit'));
  rows.kb_pages.shift();
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await waitFor(() => expect(result.current.comments).toHaveLength(0));
  expect(result.current.attachments).toEqual([]);
  expect(result.current.pages.some(p => p.id === 'doc0000')).toBe(false);
  unmount();
  const count = reads.length;
  window.dispatchEvent(new Event('focus'));
  expect(reads).toHaveLength(count);
});

it('continues after short pages under a lower gateway cap', async () => {
  const { rows } = install(37);
  const { result } = renderHook(() => useKnowledgeBase('doc0500', actor));
  await waitFor(() => expect(result.current.ready).toBe(true));
  expect(result.current.pages.map(p => p.id)).toEqual(rows.kb_pages.map(p => p.id));
  await waitFor(() => expect(result.current.attachments).toHaveLength(1001));
  expect(result.current.attachments[1000].id).toBe('1000');
});
