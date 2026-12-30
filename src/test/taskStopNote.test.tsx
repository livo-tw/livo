import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import TaskTimeTab from '@/components/task-detail/TaskTimeTab';
import type { TaskDetailState } from '@/components/task-detail/hooks/useTaskDetail';

const update = vi.hoisted(() => vi.fn(() => ({ eq: async (): Promise<{ error: null }> => ({ error: null }) })));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { from: () => ({ update }) } }));
vi.mock('@/lib/boardQueries', () => ({
  fetchBoardRows: async () => ({
    data: update.mock.calls.length ? [] : [{
      id: 'timer', task_id: 'example', member_id: 'me', entry_date: '2026-01-01',
      started_at: '2026-01-01T00:00:00Z', ended_at: null as null, minutes: 0, note: '',
    }],
    error: null as null,
  }),
}));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
afterEach(cleanup);

it('only saves a stop note after an explicit save', async () => {
  const detail = { task: { id: 'example' }, currentMemberId: 'me', users: [], allTasks: [], permissions: {} } as unknown as TaskDetailState;
  render(<TaskTimeTab detail={detail} />);
  fireEvent.click(await screen.findByText('taskDetail.time.stop'));
  const input = await screen.findByPlaceholderText('taskDetail.time.notePlaceholder');
  const note = 'Work still in progress. '.repeat(20);
  fireEvent.change(input, { target: { value: note } });
  const backdrop = screen.getByRole('dialog').parentElement!;
  fireEvent.mouseDown(backdrop);
  fireEvent.click(backdrop);
  expect(update).toHaveBeenCalledTimes(1); // stopping the timer
  expect(input).toBeInTheDocument();
  expect(input).toHaveValue(note);
  fireEvent.click(screen.getByText('taskDetail.time.noteSave'));
  await waitFor(() => expect(update).toHaveBeenLastCalledWith({ note: note.trim() }));
  expect(update).toHaveBeenCalledTimes(2);
});
