import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRenderCell } from '@/hooks/useListColumns';
import { useLocalDay } from '@/hooks/useLocalDay';
import { isTaskOverdue, localDayKey, localTaskDate, taskDaysRemaining } from '@/lib/taskDueDate';
import type { Task } from '@/types';

afterEach(() => { cleanup(); vi.useRealTimers(); });
describe('calendar deadline semantics', () => {
  const cell = buildRenderCell({
    allTasks: [], statuses: [], users: [], allProjects: [], tags: [],
    sprints: [], taskDependencies: [], customFields: [], customFieldValues: [],
  }, date => date || '');
  it.each([[0, 0], [7, 59], [8, 1], [23, 59]])('uses the local calendar day in task list cells at %i:%i', (hour, minute) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 13, hour, minute));
    const task = { id: 'example', dueDate: '2026-12-13' } as Task;
    const view = render(<>{cell(task, 'dueDate')}</>);
    expect(screen.getByText(task.dueDate!)).not.toHaveClass('text-destructive');
    vi.setSystemTime(new Date(2026, 11, 14));
    view.rerender(<>{cell(task, 'dueDate')}</>);
    expect(screen.getByText(task.dueDate!)).toHaveClass('text-destructive');
  });
  it('keeps explicit instants precise, including offsets, and skips invalid dates', () => {
    const now = new Date('2026-12-13T00:00:00Z');
    expect(isTaskOverdue('2026-12-13T07:59:59.999+08:00', now)).toBe(true);
    expect(isTaskOverdue('2026-12-13T08:00:00+08:00', now)).toBe(false);
    expect(isTaskOverdue('2026-12-12T16:00:01-08:00', now)).toBe(false);
    expect(isTaskOverdue('2026-02-30', now)).toBe(false);
    expect(isTaskOverdue(null, now)).toBe(false);
    expect(isTaskOverdue('unknown', now)).toBe(false);
  });
  it('preserves date-only labels and day counts over daylight-saving boundaries', () => {
    expect(localDayKey(localTaskDate('2026-03-08'))).toBe('2026-03-08');
    expect(taskDaysRemaining('2026-03-09', new Date(2026, 2, 8, 22))).toBe(1);
    expect(taskDaysRemaining('2026-11-02', new Date(2026, 10, 1))).toBe(1);
  });
  it('shares one timer across cards, catches up on resume and releases it on unmount', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 13, 11));
    const first = renderHook(useLocalDay);
    const second = renderHook(useLocalDay);
    expect(vi.getTimerCount()).toBe(1);
    vi.setSystemTime(new Date(2026, 11, 15, 13));
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(first.result.current).toBe(new Date(2026, 11, 15).getTime());
    expect(second.result.current).toBe(first.result.current);
    first.unmount();
    expect(vi.getTimerCount()).toBe(1);
    second.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
