import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchPendingFeatureApprovals } from '@/lib/featureToggleQueries';
import WorkReportHistory from '@/components/work-report/WorkReportHistory';

const state = vi.hoisted(() => ({
  rows: Array.from({ length: 1001 }, (_, n) => ({ id: String(n).padStart(5, '0'), task_id: String(n).padStart(5, '0'),
    status: 'pending', title: 'Example ' + n, user_id: 'member', report_type: 'daily', updated_at: '2026-01-01',
    period_start: '2026-01-01', is_edited: false })),
  fail: false, failTask: false, selected: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/work-report/types', () => ({ getTabLabels: () => ({ daily: 'daily' }) }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: {
  from(table: string) {
    let rows = state.rows;
    let offset = 0, limit = 7;
    const query = {
      select: (fields: string) => { state.selected(table, fields); return query; },
      eq: (key: keyof typeof state.rows[number], value: string) => { rows = rows.filter(r => r[key] === value); return query; },
      gt: (_: string, value: string) => { rows = rows.filter(r => r.id > value); return query; },
      in: (_: string, ids: string[]) => { rows = rows.filter(r => ids.includes(r.id)); return query; },
      order: () => query,
      range: (from: number, end: number) => { offset = from; limit = Math.min(7, end - from + 1); return query; },
      limit: (n: number) => { limit = Math.min(7, n); return query; },
      then(resolve: (v: unknown) => void) {
        if ((table === 'tasks' && state.failTask) || (offset > 0 && state.fail)) return resolve({ data: null, error: { message: 'page unavailable' } });
        return resolve({ data: rows.slice(offset, offset + limit), count: rows.length, error: null });
      },
    };
    return query;
  },
} }));

beforeEach(() => { state.fail = false; state.failTask = false; state.selected.mockClear(); });
afterEach(cleanup);

it('reads complete pending approval and linked task sets under a small API cap', async () => {
  const requests = await fetchPendingFeatureApprovals();
  expect(requests.map(row => row.task.id)).toEqual(state.rows.map(row => row.id));
  state.failTask = true;
  await expect(fetchPendingFeatureApprovals()).rejects.toBeDefined();
});

describe('report history', () => {
  it('supports the last page, selection, back navigation and retry without reading all bodies', async () => {
    const onSelect = vi.fn();
    render(<WorkReportHistory memberId="member" reportType="daily" onSelect={onSelect} />);
    await screen.findByText('Example 19');
    expect(screen.queryByText('Example 20')).toBeNull();
    state.fail = true;
    fireEvent.click(screen.getByRole('button', { name: 'qa.next' }));
    await screen.findByRole('alert');
    state.fail = false;
    fireEvent.click(screen.getByText('common.retry'));
    await screen.findByText('Example 39');
    fireEvent.click(screen.getByText('51'));
    fireEvent.click(await screen.findByText('Example 1000'));
    expect(onSelect).toHaveBeenCalledWith('2026-01-01');
    fireEvent.click(screen.getByRole('button', { name: 'qa.previous' }));
    await screen.findByText('Example 999');
    expect(state.selected.mock.calls.every(([table, fields]) => table === 'work_reports' && fields !== '*' && !fields.includes('content'))).toBe(true);
  });

  it('clears the old member results when scope changes', async () => {
    const view = render(<WorkReportHistory memberId="member" reportType="daily" onSelect={vi.fn()} />);
    await screen.findByText('Example 0');
    view.rerender(<WorkReportHistory memberId="other" reportType="daily" onSelect={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText('Example 0')).toBeNull());
    await screen.findByText('workReport.noHistory');
  });
});
