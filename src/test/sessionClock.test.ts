import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCfClient, getStoredSession } from '@/integrations/backend/cfClient';

// A server whose clock is right, and a browser whose clock may not be.
const HOUR = 3_600_000, MINUTE = 60_000;
const client = createCfClient() as import('@supabase/supabase-js').SupabaseClient;
let start = 0, serial = 0, sendsLeft = true;
let renewals: number[] = [], rejected = 0;
let renewal: (() => Response) | null = null; // what the server answers instead of a new login
const issued = new Map<string, number>();
const serverStart = Date.parse('2026-12-24T00:00:00.000Z');
const elapsed = () => performance.now() - start;
const serverNow = () => serverStart + elapsed();
const clockOff = (hours: number) => vi.setSystemTime(serverNow() + hours * HOUR);
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

function issue() {
  const token = 'example-' + ++serial, seconds = Math.floor(serverNow() / 1000) + 3600;
  issued.set(token, seconds * 1000);
  return { user: { id: 'one', email: 'one@example.com' }, access_token: token, refresh_token: 'example-refresh-' + serial,
    expires_at: seconds, ...(sendsLeft ? { expires_in: 3600 } : {}) };
}
async function server(input: RequestInfo | URL, init?: RequestInit) {
  const path = new URL(String(input), 'http://localhost').pathname;
  if (path.endsWith('/auth/refresh')) {
    renewals.push(elapsed());
    if (renewal) return renewal();
  }
  if (path.includes('/auth/')) return json(path.endsWith('/logout') ? {} : { session: issue(), error: null });
  const token = new Headers(init?.headers).get('Authorization')?.slice(7) || '';
  if (!((issued.get(token) ?? 0) > serverNow())) { rejected++; return json({ error: { message: 'unauthorized' } }, 401); }
  return json({ data: [], error: null });
}
/** Work every `step` for `length`, as an open page does. */
async function work(length: number, step = 10_000) {
  for (let t = 0; t < length; t += step) {
    await vi.advanceTimersByTimeAsync(step);
    await client.from('tasks').select('id');
    await client.auth.getSession();
  }
}
const signIn = () => client.auth.signInWithPassword({ email: 'one@example.com', password: 'example-only' });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  start = performance.now(); renewals = []; rejected = 0; renewal = null; sendsLeft = true; issued.clear();
  vi.setSystemTime(serverStart);
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(async () => {
  await client.auth.signOut();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.removeItem('livo-auth');
});

it.each([['right', 0], ['2 hours fast', 2], ['3 hours slow', -3], ['5 minutes fast', 1 / 12]])(
  'renews a login on time when the clock is %s', async (_, hours) => {
    clockOff(hours);
    await signIn();
    await work(5 * MINUTE);
    expect(renewals).toEqual([]);
    await work(4 * HOUR, MINUTE);
    expect(rejected).toBe(0);
    expect(renewals).toHaveLength(4);
    renewals.forEach((at, n) => expect(at / MINUTE).toBeCloseTo(59 * (n + 1), 0));
  });

it.each([['set right', 2, 0], ['set wrong', 0, 2], ['set back', 0, -3]])(
  'keeps working when the clock is %s with a page open', async (_, before, after) => {
    clockOff(before);
    await signIn();
    await work(10 * MINUTE);
    clockOff(after);
    await work(5 * MINUTE);
    expect(renewals.length).toBeLessThanOrEqual(1);
    await work(2 * HOUR, MINUTE);
    expect(rejected).toBe(0);
    expect(renewals.length).toBeLessThanOrEqual(3);
  });

it('spaces renewals out when an older server sends no remaining seconds', async () => {
  sendsLeft = false;
  clockOff(2);
  await signIn();
  await work(5 * MINUTE, 1000);
  expect(rejected).toBe(0);
  expect(renewals.length).toBeLessThanOrEqual(11);
  renewals.slice(1).forEach((at, n) => expect(at - renewals[n]).toBeGreaterThanOrEqual(30_000));
});

it('takes the remaining time from an invitation as well', async () => {
  clockOff(2);
  const claims = { sub: 'one', email: 'one@example.com', exp: Math.floor(serverNow() / 1000) + 3600 };
  await client.auth.setSession({ access_token: `e.${btoa(JSON.stringify(claims))}.x`, refresh_token: 'example-refresh', expires_in: 3600 } as never);
  await work(5 * MINUTE);
  expect(renewals).toEqual([]);
  expect(getStoredSession()?.expires_at).toBe(Math.floor((serverStart + 2 * HOUR) / 1000) + 3600);
});

const offline = () => { throw new TypeError('Failed to fetch'); };
/** The computer sleeps: its clock goes on, while timers and the steady clock stand still. */
const sleep = (length: number) => {
  for (const [token, end] of issued) issued.set(token, end - length);
  vi.setSystemTime(Date.now() + length);
};
const read = () => client.from('tasks').select('id');

it.each([
  ['no network', offline],
  ['a restarting server', () => json({ error: 'unavailable' }, 503)],
  ['a busy server', () => json({ error: { message: 'Too many requests' } }, 429)],
  ['a page that is not from LIVO', () => new Response('<html>Sign in to this Wi-Fi</html>', { headers: { 'Content-Type': 'text/html' } })],
])('stays signed in when a computer wakes up to %s', async (_, answer) => {
  await signIn();
  await work(10 * MINUTE);
  sleep(2 * HOUR);
  renewal = answer;
  // An expired login is not sent: the refusal would look like being signed out.
  expect((await read()).error?.message).toBe('Network error');
  const kept = await client.auth.getSession();
  expect(kept.data.session).not.toBeNull();
  expect(kept.error?.message).toBe('Network error');
  expect(rejected).toBe(0);
  renewal = null;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(renewals.length).toBeGreaterThan(1);
  expect((await read()).error).toBeNull();
  expect((await client.auth.getSession()).error).toBeNull();
  expect(rejected).toBe(0);
});

it('keeps using a login that still runs while its renewal fails, and tries every 10 seconds', async () => {
  await signIn();
  renewal = () => json({ error: 'unavailable' }, 503);
  await work(59 * MINUTE);
  expect(renewals).toHaveLength(1);
  expect((await read()).error).toBeNull();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(renewals).toHaveLength(3);
  renewal = null;
  await vi.advanceTimersByTimeAsync(10_000);
  await work(5 * MINUTE);
  expect(renewals).toHaveLength(4);
  expect(rejected).toBe(0);
});

it('renews after a sleep that began right after the last renewal', async () => {
  await signIn();
  await work(59 * MINUTE);
  expect(renewals).toHaveLength(1);
  sleep(2 * HOUR);
  expect((await read()).error).toBeNull();
  expect(rejected).toBe(0);
  expect(renewals).toHaveLength(2);
});

it.each([['with status 200', 200], ['with status 401', 401]])('signs out when the server refuses the renewal %s', async (_, status) => {
  await signIn();
  renewal = () => json({ user: null, session: null, error: { message: 'Invalid Refresh Token' } }, status);
  await work(60 * MINUTE);
  expect(getStoredSession()).toBeNull();
  expect(renewals).toHaveLength(1);
});
