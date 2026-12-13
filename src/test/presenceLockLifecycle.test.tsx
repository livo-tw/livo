import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePresenceLock } from '@/hooks/usePresenceLock';

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  track: vi.fn(),
  fetch: vi.fn(),
  member: 'example-member',
}));
vi.mock('@/context/AuthContext', () => ({ useAuthContext: () => ({ currentMemberId: state.member }) }));
vi.mock('@/context/MemberContext', () => ({ useMemberContext: () => ({ users: [] as unknown[] }) }));
vi.mock('@/integrations/supabase/client', () => ({ USING_MOCK_BACKEND: false }));
vi.mock('@/lib/apiBase', () => ({ USE_CF_BACKEND: true, getAccessTokenSync: () => 'fixture', rpcUrl: (key: string) => '/rpc/' + key }));
vi.mock('@/integrations/supabase/knowledgeClient', () => ({
  knowledgeClient: {
    from: () => ({ select: () => ({ gt: async () => ({ data: [] as unknown[] }) }) }),
    channel: () => ({ on() { return this; }, subscribe() { return this; }, track: state.track, untrack: vi.fn() }),
    removeChannel: vi.fn(),
    rpc: state.rpc,
  },
}));

beforeEach(() => {
  vi.useFakeTimers();
  state.member = 'example-member';
  state.rpc.mockReset().mockResolvedValue({ data: { acquired: true } });
  state.track.mockReset();
  state.fetch.mockReset().mockResolvedValue({});
  vi.stubGlobal('fetch', state.fetch);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('per-view lock lifetime', () => {
  it('leaves another tab’s locks untouched when this member closes an idle tab', async () => {
    const tab = renderHook(() => usePresenceLock('idle'));
    await act(async () => {
      await tab.result.current.releaseLock('other-tab-key');
      window.dispatchEvent(new Event('beforeunload'));
      window.dispatchEvent(new Event('pagehide'));
    });
    tab.unmount();
    expect(state.fetch).not.toHaveBeenCalled();
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it('keeps renewing after a cancelled navigation, then releases only held keys on actual exit', async () => {
    const tab = renderHook(() => usePresenceLock('active'));
    await act(async () => {
      await tab.result.current.acquireLock('mine');
      window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(state.fetch).not.toHaveBeenCalled();
    expect(state.rpc).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('pagehide'));
    expect(state.fetch).toHaveBeenCalledExactlyOnceWith('/rpc/release_field_lock', expect.objectContaining({
      keepalive: true, body: JSON.stringify({ p_lock_key: 'mine', p_member_id: state.member }),
    }));
    tab.unmount();
    expect(state.rpc).toHaveBeenCalledTimes(2);
  });

  it('ignores delayed successful acquisitions after unmount', async () => {
    let done!: (value: unknown) => void;
    state.rpc.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
    const tab = renderHook(() => usePresenceLock('pending'));
    const pending = tab.result.current.acquireLock('late');
    tab.unmount();
    done({ data: { acquired: true } });
    expect(await pending).toEqual({ acquired: false });
    expect(state.track).not.toHaveBeenCalled();
    expect(state.rpc).toHaveBeenCalledOnce();
  });

  it('uses scoped RPC release on normal unmount', async () => {
    const tab = renderHook(() => usePresenceLock('active'));
    await act(async () => { await tab.result.current.acquireLock('mine'); });
    tab.unmount();
    expect(state.rpc).toHaveBeenLastCalledWith('release_field_lock', { p_lock_key: 'mine', p_member_id: state.member });
    expect(state.fetch).not.toHaveBeenCalled();
  });
});
