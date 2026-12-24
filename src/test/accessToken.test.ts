import { readdirSync, readFileSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';
import { accessToken } from '@/lib/accessToken';
import { callFunction } from '@/lib/callFunction';
import { taskCommentRequest } from '@/lib/taskCommentClient';

const mocks = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock('@/integrations/supabase/client', () => ({ USING_MOCK_BACKEND: false, supabase: { auth: { getSession: mocks.getSession } } }));
vi.mock('@/lib/apiBase', () => ({ USE_CF_BACKEND: true, fnUrl: (name: string) => 'https://api.example.com/' + name }));
const session = { access_token: 'example' };
const sent = vi.fn(async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } }));
beforeEach(() => { sent.mockClear(); vi.stubGlobal('fetch', sent); });

it('hands out the login, or nothing when nobody is signed in', async () => {
  mocks.getSession.mockResolvedValue({ data: { session }, error: null });
  expect(await accessToken()).toBe('example');
  mocks.getSession.mockResolvedValue({ data: { session: null }, error: null });
  expect(await accessToken()).toBe('');
  // The self-hosted client: this login is gone, and pages for signed-out visitors go on.
  mocks.getSession.mockResolvedValue({ data: { session: null }, error: { message: 'Invalid Refresh Token' } });
  expect(await accessToken()).toBe('');
});

it('sends nothing with a login that has run out and cannot be renewed yet', async () => {
  mocks.getSession.mockResolvedValue({ data: { session }, error: { message: 'Network error' } });
  await expect(callFunction('example', {})).rejects.toThrow('Network error');
  await expect(taskCommentRequest('summary', {})).rejects.toThrow('Network error');
  expect(sent).not.toHaveBeenCalled();
});

it('is the only way a request of its own gets a login', () => {
  const own = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .map(file => file.replace(/\\/g, '/'))
    .filter(file => /\.tsx?$/.test(file) && !/(^|\/)test\/|\.test\./.test(file))
    .filter(file => /auth\.getSession\(\)[^]{0,200}access_token/.test(readFileSync('src/' + file, 'utf8')));
  expect(own.sort()).toEqual([
    'components/integrations/SlackActionsSection.tsx', // self-hosted only
    'lib/accessToken.ts',
    'lib/qa/externalProfile.ts', // self-hosted only
  ]);
});
