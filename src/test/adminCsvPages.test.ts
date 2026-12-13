import { afterEach, describe, expect, it, vi } from 'vitest';
import { readStableCsvTables } from '@/components/system-admin/AdminImportExportSection';

const fixture = vi.hoisted(() => ({
  count: 0, changing: false, scans: 0, failAt: -1, pageSize: 300,
}));
vi.mock('@/components/system-admin/JiraImportCard', () => ({ default: (): null => null }));
vi.mock('@/lib/activityLog', () => ({ logActivity: vi.fn() }));
vi.mock('@/integrations/supabase/client', () => ({
  supabase: {
    from: (table: string) => ({
      select() {
        let cursor = 0;
        return {
          order() { return this; }, limit() { return this; },
          gt(_key: string, value: string) { cursor = Number(value); return this; },
          then(done: (value: unknown) => void) {
            if (table !== 'tasks') return done({ error: null, data: [], count: 0 });
            if (cursor === 0) fixture.scans++;
            if (cursor === fixture.failAt) return done({ error: { message: 'read unavailable' }, data: null });
            const n = Math.min(fixture.pageSize, fixture.count - cursor);
            return done({
              data: Array.from({ length: n }, (_, i) => ({
                id: String(cursor + i + 1).padStart(6, '0'), created_at: '2026-01-01',
                title: fixture.changing && fixture.scans > 1 ? 'changed' : 'example',
              })),
              count: fixture.count, error: null,
            });
          },
        };
      },
    }),
  },
}));

afterEach(() => { fixture.scans = 0; fixture.changing = false; fixture.failAt = -1; });

describe('administrator CSV source', () => {
  it.each([0, 1, 999, 1000, 1001, 2501, 10000])('loads all %i IDs even when capped below the requested page size', async n => {
    fixture.count = n;
    const [tasks] = await readStableCsvTables();
    expect(tasks.data?.map(row => row.id)).toEqual(Array.from({ length: n }, (_, i) => String(i + 1).padStart(6, '0')));
  });
  it('does not generate a CSV if a later page fails', async () => {
    fixture.count = 2501;
    fixture.failAt = 600;
    await expect(readStableCsvTables()).rejects.toThrow('read unavailable');
    fixture.failAt = -1;
    expect((await readStableCsvTables())[0].data?.length).toBe(2501);
  });
  it('detects concurrent edits even with an unchanged count and identical timestamps', async () => {
    fixture.count = 1001;
    fixture.changing = true;
    await expect(readStableCsvTables()).rejects.toThrow('changed');
  });
});
