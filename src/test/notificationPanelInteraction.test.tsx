import { notificationQuery } from './notificationPanelFixture';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import NotificationPanel from '@/components/NotificationPanel';

const state = vi.hoisted(() => ({
  reads: vi.fn(), change: undefined as undefined | ((payload: { eventType: string; new: Record<string, unknown> }) => void), unavailable: false, mobile: true, permission: 'default', requestPermission: vi.fn(), updates: vi.fn(), selectedTask: vi.fn(),
  rows: [] as Record<string, unknown>[],
}));
vi.mock('@/integrations/supabase/client', () => {
  const channel = { on: (_name: string, _filter: unknown, callback: typeof state.change) => { state.change = callback; return channel; }, subscribe: () => channel };
  return { supabase: {
    from: () => { state.reads(); return notificationQuery(state.rows, state.updates, state.unavailable); },
    channel: () => channel, removeChannel: () => {},
  } };
});
vi.mock('@/context/AuthContext', () => ({ useAuthContext: () => ({ currentMemberId: 'example-member' }) }));
vi.mock('@/context/MemberContext', () => ({ useMemberContext: () => ({ users: [] as never[] }) }));
vi.mock('@/context/TaskContext', () => ({ useTaskContext: () => ({ allTasks: [{ id: 'example-task', taskKey: 'EX-1', title: 'Example task' }] }) }));
vi.mock('@/context/UIContext', () => ({ useUIContext: () => ({
  approvalsEnabled: true, featureToggles: { qa: true }, featureTogglesReady: true,
  setSelectedTask: state.selectedTask, currentView: 'board', setCurrentView: vi.fn(),
}) }));
vi.mock('@/hooks/useBrowserNotification', () => ({ useBrowserNotification: () => ({
  permission: state.permission, requestPermission: state.requestPermission, sendNotification: vi.fn(),
}) }));
vi.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => state.mobile }));

beforeEach(async () => {
  vi.clearAllMocks(); state.unavailable = false; state.mobile = true; state.permission = 'default'; state.rows = [];
  await i18n.changeLanguage('en');
});
afterEach(async () => { cleanup(); await i18n.changeLanguage('zh-TW'); });

const openPanel = async () => {
  const trigger = screen.getByRole('button', { name: /notifications/i });
  trigger.focus(); await act(async () => { fireEvent.click(trigger); });
  return { trigger, panel: screen.getByRole('dialog', { name: i18n.t('notification.panelTitle') }) };
};

describe('notification panel dismissal and navigation', () => {
  it('provides a translated close button that returns focus without requesting browser permission or changing notifications', async () => {
    render(<NotificationPanel />); const { trigger, panel } = await openPanel();
    const close = within(panel).getByRole('button', { name: i18n.t('common.close') });
    expect(document.activeElement).toBe(close);
    fireEvent.click(close);
    expect(screen.queryByRole('dialog')).toBeNull(); expect(document.activeElement).toBe(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(state.requestPermission).not.toHaveBeenCalled(); expect(state.updates).not.toHaveBeenCalled();
  });

  it('dismisses Escape from the browser-notification action and restores the invoking trigger', async () => {
    render(<NotificationPanel />); const { trigger, panel } = await openPanel();
    const enable = within(panel).getByRole('button', { name: i18n.t('notification.enableButton') });
    enable.focus(); fireEvent.keyDown(enable, { key: 'Escape', code: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull(); expect(document.activeElement).toBe(trigger);
    expect(state.requestPermission).not.toHaveBeenCalled();
  });

  it('keeps the explicit permission action available without requesting permission on open', async () => {
    render(<NotificationPanel />); const { panel } = await openPanel();
    expect(state.requestPermission).not.toHaveBeenCalled();
    fireEvent.click(within(panel).getByRole('button', { name: i18n.t('notification.enableButton') }));
    expect(state.requestPermission).toHaveBeenCalledTimes(1); expect(screen.getByRole('dialog')).toBe(panel);
  });

  it('contains keyboard focus on a phone and respects an Escape already consumed by another control', async () => {
    render(<NotificationPanel />); const { panel } = await openPanel();
    const close = within(panel).getByRole('button', { name: i18n.t('common.close') });
    const enable = within(panel).getByRole('button', { name: i18n.t('notification.enableButton') });
    enable.focus(); fireEvent.keyDown(enable, { key: 'Tab' }); expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true }); expect(document.activeElement).toBe(enable);
    const consumed = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }); consumed.preventDefault();
    fireEvent(enable, consumed); expect(screen.getByRole('dialog')).toBe(panel);
  });

  it('retains desktop dropdown semantics and closes Escape without trapping focus', async () => {
    state.mobile = false;
    render(<><NotificationPanel /><button>Outside panel</button></>); const { trigger, panel } = await openPanel();
    expect(panel).not.toHaveAttribute('aria-modal'); expect(document.activeElement).toBe(trigger);
    const outside = screen.getByRole('button', { name: 'Outside panel' }); outside.focus();
    fireEvent.keyDown(outside, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull(); expect(document.activeElement).toBe(trigger);
    outside.focus(); fireEvent.keyDown(outside, { key: 'Escape' }); expect(document.activeElement).toBe(outside);
  });

  it('counts beyond the first 50, navigates tied timestamps and reads only the current inbox', async () => {
    state.rows = Array.from({ length: 102 }, (_, i) => ({
      id: String(i).padStart(3,'0'), recipient_id: 'example-member', sender_id: 'sender', type: 'comment',
      content: 'Notice ' + i, is_read: false, created_at: '2026-12-01T00:00:00Z',
    }));
    state.rows.push({ ...state.rows[0], id: 'foreign', recipient_id: 'other' });
    render(<NotificationPanel />);
    const { trigger } = await openPanel();
    expect(trigger.getAttribute('aria-label')).toContain('102');
    expect(screen.getByText('Notice 101')).toBeInTheDocument();
    expect(screen.queryByText('Notice 0')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('notification.lastPage') }));
    expect(await screen.findByText('Notice 0')).toBeInTheDocument();
    fireEvent.click(screen.getByText(i18n.t('notification.markAllRead')));
    await waitFor(() => expect(state.rows.filter(r => !r.is_read).map(r => r.id)).toEqual(['foreign']));
  });
  it('retries an unavailable read without reporting an empty inbox', async () => {
    state.unavailable = true;
    render(<NotificationPanel />); await openPanel();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(i18n.t('notification.emptyTitle'))).toBeNull();
    state.unavailable = false;
    fireEvent.click(screen.getByText(i18n.t('common.retry')));
    expect(await screen.findByText(i18n.t('notification.emptyTitle'))).toBeInTheDocument();
  });
  it('coalesces a burst of realtime changes into a single scoped refresh and cancels on unmount', async () => {
    vi.useFakeTimers();
    try {
      const view = render(<NotificationPanel />);
      await act(async () => {});
      state.reads.mockClear();
      await act(async () => {
        for (let n = 0; n < 100; n++) state.change?.({ eventType: 'UPDATE', new: { id: String(n), recipient_id: 'example-member' } });
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(state.reads).toHaveBeenCalledTimes(2); // current page plus exact unread count
      state.reads.mockClear();
      await act(async () => {
        state.change?.({ eventType: 'UPDATE', new: { recipient_id: 'another-member' } });
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(state.reads).not.toHaveBeenCalled();
      state.change?.({ eventType: 'DELETE', new: {} });
      view.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(state.reads).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it('still marks a selected notification as read and opens its task', async () => {
    state.rows = [{ id: 'example-notification', recipient_id: 'example-member', sender_id: 'example-sender',
      type: 'comment', task_id: 'example-task', content: 'Example reply', is_read: false, created_at: new Date().toISOString() }];
    render(<NotificationPanel />); await openPanel();
    const notification = await screen.findByRole('button', { name: /Example reply/ }); fireEvent.click(notification);
    await waitFor(() => expect(state.updates).toHaveBeenCalledWith({ is_read: true }));
    expect(state.selectedTask).toHaveBeenCalledWith(expect.objectContaining({ id: 'example-task' }));
    expect(screen.queryByRole('dialog')).toBeNull(); expect(state.requestPermission).not.toHaveBeenCalled();
  });
});
