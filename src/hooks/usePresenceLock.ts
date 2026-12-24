import { useState, useEffect, useRef, useCallback } from 'react';
import { USING_MOCK_BACKEND } from '@/integrations/supabase/client';
import { knowledgeClient as supabase } from '@/integrations/supabase/knowledgeClient';
import type { RealtimeChannel } from '@supabase/supabase-js';
import { useAuthContext } from '@/context/AuthContext';
import { useMemberContext } from '@/context/MemberContext';
import { rpcUrl, getAccessTokenSync, USE_CF_BACKEND } from '@/lib/apiBase';

export interface PresenceViewer {
  memberId: string;
  name: string;
  avatar: string;
  color: string;
  editingField?: string;
}

const IS_LOCAL = USING_MOCK_BACKEND;
const LOCK_TTL = 15;        // seconds — max time a lock survives without heartbeat
const HEARTBEAT_MS = 6_000;  // 6s — renew held locks (must be < LOCK_TTL)

function releaseOnExit(fieldKey: string, memberId: string) {
  try {
    const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || '';
    const token = getAccessTokenSync() || key;
    if (!token) return; // The lock ran out long before the login did.
    void fetch(rpcUrl('release_field_lock'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${token}` },
      body: JSON.stringify({ p_lock_key: fieldKey, p_member_id: memberId }),
      keepalive: true,
    }).catch(() => { /* The short server TTL also covers interrupted navigation. */ });
  } catch { /* The TTL is the final fallback. */ }
}

/**
 * Hook for edit locking on management views.
 *
 * Production locking:
 *   - acquire/release via `field_locks` DB table (atomic, server-side)
 *   - "who is editing" driven by Realtime subscription on `field_locks`
 *     (much more reliable than Presence API)
 *   - Presence kept only for "who is viewing this page" avatars
 *   - TTL 15s + heartbeat 6s = stale locks clear fast even if release fails
 *
 * Local-mock mode: Presence-only (same as before).
 */
export function usePresenceLock(channelName: string, disabled = false) {
  const { currentMemberId } = useAuthContext();
  const { users } = useMemberContext();
  const [viewers, setViewers] = useState<PresenceViewer[]>([]);
  // DB-driven active locks from other users: { lock_key → locked_by }
  const [activeLocks, setActiveLocks] = useState<Map<string, string>>(new Map());
  const channelRef = useRef<RealtimeChannel | null>(null);
  const usersRef = useRef(users);
  const editingFieldRef = useRef<string | null>(null);
  const heldLocksRef = useRef<Set<string>>(new Set());
  const generation = useRef(0);
  const pending = useRef(new Map<string, symbol>());
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => { usersRef.current = users; }, [users]);

  // ── Subscribe to field_locks table changes (reliable editing indicator) ──
  useEffect(() => {
    if (IS_LOCAL || !currentMemberId || disabled) return;

    let live = true;
    // Initial load: fetch current locks
    const loadLocks = async () => {
      const { data } = await supabase
        .from('field_locks')
        .select('lock_key, locked_by')
        .gt('expires_at', new Date().toISOString());
      if (live && data) {
        const map = new Map<string, string>();
        data.forEach((row: { lock_key: string; locked_by: string }) => {
          if (row.locked_by !== currentMemberId) {
            map.set(row.lock_key, row.locked_by);
          }
        });
        setActiveLocks(map);
      }
    };
    loadLocks();

    // Realtime subscription for lock changes
    const lockChannel = supabase
      .channel(`field-locks-${channelName}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'field_locks' }, () => {
        // Re-fetch all active locks on any change
        loadLocks();
      })
      .subscribe();

    // Periodic re-fetch as a safety net (every 10s)
    const pollInterval = setInterval(loadLocks, 10_000);

    return () => {
      live = false;
      clearInterval(pollInterval);
      supabase.removeChannel(lockChannel);
    };
  }, [channelName, currentMemberId, disabled]);

  // ── Presence channel (who is VIEWING — avatars only) ──────────────
  useEffect(() => {
    if (!currentMemberId || disabled) return;

    const channel = supabase.channel(channelName, {
      config: { presence: { key: currentMemberId }, ...(!USE_CF_BACKEND && !USING_MOCK_BACKEND ? { private: true } : {}) },
    });

    channel
      .on('presence', { event: 'sync' }, () => {
        const state = channel.presenceState();
        const list: PresenceViewer[] = [];
        Object.entries(state).forEach(([key, presences]) => {
          if (key !== currentMemberId && Array.isArray(presences) && presences.length > 0) {
            const p = presences[0] as { name?: string; avatar?: string; color?: string; editingField?: string };
            list.push({
              memberId: key,
              name: p.name || '',
              avatar: p.avatar || '',
              color: p.color || '#6B778C',
              editingField: p.editingField || undefined,
            });
          }
        });
        setViewers(list);
      })
      .subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          const me = usersRef.current.find(u => u.id === currentMemberId);
          await channel.track({
            name: me?.name || '',
            avatar: me?.avatar || '',
            color: me?.color || '#6B778C',
            editingField: editingFieldRef.current,
          });
        }
      });

    channelRef.current = channel;

    return () => {
      channel.untrack();
      supabase.removeChannel(channel);
      channelRef.current = null;
      setViewers([]);
    };
  }, [channelName, currentMemberId, disabled]);

  // ── Heartbeat: renew DB locks every 6s ─────────────────────────
  useEffect(() => {
    if (IS_LOCAL || !currentMemberId || disabled) return;

    heartbeatRef.current = setInterval(async () => {
      const scope = generation.current;
      for (const lockKey of heldLocksRef.current) {
        if (scope !== generation.current) break;
        try {
          await supabase.rpc('acquire_field_lock', {
            p_lock_key: lockKey,
            p_member_id: currentMemberId,
            p_ttl_seconds: LOCK_TTL,
          });
        } catch { /* lock will expire naturally */ }
      }
    }, HEARTBEAT_MS);

    return () => {
      if (heartbeatRef.current) clearInterval(heartbeatRef.current);
    };
  }, [currentMemberId, disabled]);

  // beforeunload is cancellable. Only pagehide confirms a real departure.
  // The server identifies a lock by key and member, never by browser tab.
  useEffect(() => {
    if (IS_LOCAL || !currentMemberId || disabled) return;
    const releaseHeld = (leaving: boolean) => {
      generation.current++;
      pending.current.clear();
      editingFieldRef.current = null;
      const keys = [...heldLocksRef.current];
      heldLocksRef.current.clear();
      for (const lockKey of keys) {
        if (leaving) releaseOnExit(lockKey, currentMemberId);
        else Promise.resolve(supabase.rpc('release_field_lock', {
          p_lock_key: lockKey, p_member_id: currentMemberId,
        })).catch(() => { /* Expiration handles an interrupted release. */ });
      }
    };
    const onHide = (event: PageTransitionEvent) => {
      if (!event.persisted) releaseHeld(true);
    };
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      releaseHeld(false);
    };
  }, [channelName, currentMemberId, disabled]);

  // ── acquireLock ─────────────────────────────────────────────────
  const acquireLock = useCallback(async (fieldKey: string): Promise<{ acquired: boolean; lockerName?: string }> => {
    if (!currentMemberId || disabled) return { acquired: false };

    if (IS_LOCAL) {
      const existing = viewers.find(v => v.editingField === fieldKey);
      if (existing) return { acquired: false, lockerName: existing.name };
      editingFieldRef.current = fieldKey;
      const channel = channelRef.current;
      if (channel) {
        const me = usersRef.current.find(u => u.id === currentMemberId);
        await channel.track({ name: me?.name || '', avatar: me?.avatar || '', color: me?.color || '#6B778C', editingField: fieldKey });
      }
      return { acquired: true };
    }

    // Late replies cannot safely release a lock now held by a newer view.
    // Leave an abandoned in-flight grant to expire without renewing it.
    if (!channelRef.current) return { acquired: false };
    const attempt = Symbol();
    const scope = generation.current;
    pending.current.set(fieldKey, attempt);
    try {
      const { data, error } = await supabase.rpc('acquire_field_lock', {
        p_lock_key: fieldKey,
        p_member_id: currentMemberId,
        p_ttl_seconds: LOCK_TTL,
      });

      if (pending.current.get(fieldKey) !== attempt) return { acquired: false };
      if (error) {
        console.error('[LIVO] acquire_field_lock error:', error);
        return { acquired: false };
      } else if (!data?.acquired) {
        const locker = usersRef.current.find(u => u.id === data?.locked_by);
        return { acquired: false, lockerName: locker?.name };
      }

      heldLocksRef.current.add(fieldKey);
    } catch (err) {
      console.error('[LIVO] acquire_field_lock exception:', err);
      return { acquired: false };
    } finally {
      if (pending.current.get(fieldKey) === attempt) pending.current.delete(fieldKey);
    }

    // Also update presence for viewing indicator
    editingFieldRef.current = fieldKey;
    const channel = channelRef.current;
    if (channel) {
      const me = usersRef.current.find(u => u.id === currentMemberId);
      await channel.track({ name: me?.name || '', avatar: me?.avatar || '', color: me?.color || '#6B778C', editingField: fieldKey });
    }
    return { acquired: scope === generation.current && heldLocksRef.current.has(fieldKey) };
  }, [currentMemberId, viewers, disabled]);

  // ── releaseLock ─────────────────────────────────────────────────
  const releaseLock = useCallback(async (fieldKey?: string) => {
    if (!currentMemberId) return;

    if (fieldKey && !IS_LOCAL) {
      pending.current.delete(fieldKey);
      if (!heldLocksRef.current.delete(fieldKey)) return;
      const scope = generation.current;
      Promise.resolve(supabase.rpc('release_field_lock', {
        p_lock_key: fieldKey,
        p_member_id: currentMemberId,
      })).catch(() => {
        if (scope === generation.current && !heldLocksRef.current.has(fieldKey) && !pending.current.has(fieldKey)) {
          releaseOnExit(fieldKey, currentMemberId);
        }
      });
    }

    editingFieldRef.current = null;
    const channel = channelRef.current;
    if (channel) {
      const me = usersRef.current.find(u => u.id === currentMemberId);
      await channel.track({ name: me?.name || '', avatar: me?.avatar || '', color: me?.color || '#6B778C', editingField: null });
    }
  }, [currentMemberId]);

  // ── Legacy API ──────────────────────────────────────────────────
  const trackEditing = useCallback(async (fieldKey: string | null) => {
    if (fieldKey === null) {
      const prev = editingFieldRef.current;
      await releaseLock(prev || undefined);
    } else {
      await acquireLock(fieldKey);
    }
  }, [acquireLock, releaseLock]);

  // ── isLockedBy: check DB-driven activeLocks first, then presence ──
  const isLockedBy = useCallback((fieldKey: string): PresenceViewer | null => {
    // Check DB locks first (reliable)
    const lockedById = activeLocks.get(fieldKey);
    if (lockedById) {
      const member = usersRef.current.find(u => u.id === lockedById);
      if (member) {
        return {
          memberId: member.id,
          name: member.name,
          avatar: member.avatar || '',
          color: member.color || '#6B778C',
          editingField: fieldKey,
        };
      }
      return { memberId: lockedById, name: lockedById, avatar: '', color: '#6B778C', editingField: fieldKey };
    }
    // Fallback: presence (for local mode / graceful degradation)
    return viewers.find(v => v.editingField === fieldKey) || null;
  }, [activeLocks, viewers]);

  return { viewers, trackEditing, isLockedBy, acquireLock, releaseLock };
}
