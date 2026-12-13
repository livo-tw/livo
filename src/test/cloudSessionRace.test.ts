import { afterEach, expect, it, vi } from 'vitest';
import { createCfClient, getStoredSession } from '@/integrations/backend/cfClient';

const client = createCfClient() as import('@supabase/supabase-js').SupabaseClient;
const session = (id: string, expires: number) => ({
  access_token: 'example-' + id, refresh_token: 'example-refresh-' + id, expires_at: expires,
  user: { id, email: id + '@example.com' },
});
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
afterEach(async () => {
  await client.auth.signOut();
  vi.unstubAllGlobals();
  localStorage.removeItem('livo-auth');
});
it('does not reinstate a signed-out user when an older refresh finishes', async () => {
  let complete!: (v: Response) => void;
  const deferred = new Promise<Response>(resolve => { complete = resolve; });
  const fetcher = vi.fn().mockResolvedValue(json({})).mockResolvedValueOnce(json({ session: session('first', 1) })).mockReturnValueOnce(deferred);
  vi.stubGlobal('fetch', fetcher);
  await client.auth.signInWithPassword({ email: 'first@example.com', password: 'example-only' });
  const pending = client.auth.getSession();
  await client.auth.signOut();
  complete(json({ session: session('first', Math.floor(Date.now() / 1000) + 3600) }));
  expect((await pending).data.session).toBeNull();
  expect(getStoredSession()).toBeNull();
  expect(localStorage.getItem('livo-auth')).toBeNull();
});
it('drops the old tab on account change without overwriting the other login', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({ session: session('first', Math.floor(Date.now() / 1000) + 3600) })));
  const receive = vi.fn();
  const { data } = client.auth.onAuthStateChange(receive);
  try {
    await client.auth.signInWithPassword({ email: 'first@example.com', password: 'example-only' });
    const replacement = JSON.stringify(session('second', Math.floor(Date.now() / 1000) + 3600));
    localStorage.setItem('livo-auth', replacement);
    window.dispatchEvent(new StorageEvent('storage', { key: 'livo-auth', newValue: replacement, storageArea: localStorage }));
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(getStoredSession()).toBeNull();
    expect(receive).toHaveBeenLastCalledWith('SIGNED_OUT', null);
    expect(localStorage.getItem('livo-auth')).toBe(replacement);
  } finally { data.subscription.unsubscribe(); }
});
