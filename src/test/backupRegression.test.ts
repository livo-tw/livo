// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as snapshot from '../lib/backupSnapshot';

const source = readFileSync(new URL('../../docker/volumes/functions/scheduled-backup/index.ts', import.meta.url), 'utf8')
  .replace(/^import .*;\r?\n/gm, '');
const js = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None,
} }).outputText;
const pageSize = snapshot.BACKUP_PAGE_SIZE;
const digest = 'a'.repeat(64);

function fixture(n: number, fail = '') {
  let handler!: (req: Request) => Promise<Response>;
  const runtime = {
    env: { get: (name: string) => name === 'SUPABASE_SERVICE_ROLE_KEY' ? 'fixture' : undefined },
    serve: (h: typeof handler) => { handler = h; },
  };
  const rows = Array.from({ length: n }, (_, id) => ({ id: String(id), title: 'tied' }));
  const tables = Object.fromEntries(snapshot.backupTables('postgres').map(table => [table, {
    count: table === 'tasks' ? n : 0,
    pages: table === 'tasks' ? Array(Math.ceil(n / pageSize)).fill(digest) : [],
  }]));
  const history = vi.fn(() => ({ error: fail === 'history' ? {} : null }));
  const update = vi.fn();
  const store = new Map<string, string>([['prior.json', 'unchanged']]);
  const upload = vi.fn((name: string, content: string, options: { upsert: boolean }) => {
    if (options.upsert || store.has(name) || fail === 'upload') return { error: { message: 'upload failed' } };
    store.set(name, content);
    return { error: null };
  });
  const rpc = vi.fn(async (_: string, args?: { p_table: string; p_page: number }) => {
    if (!args) return { data: fail === 'inventory' ? null : { tables, retainedMetadata: 0, pageSize } };
    const start = pageSize * args.p_page;
    const data = rows.slice(start, start + pageSize);
    if (args.p_page === 1) {
      if (fail === 'disconnect') throw new Error('offline');
      if (fail === 'read') return { error: { message: 'read denied' } };
      if (fail === 'short') data.pop();
      if (fail === 'duplicate') data[0] = rows[0];
      if (fail === 'change') return { data: { rows: data, digest: 'b'.repeat(64) } };
    }
    return { data: { rows: data, digest } };
  });
  const client = {
    rpc,
    auth: { getUser: async () => ({ data: { user: { id: 'actor' } } }) },
    from: (table: string) => ({
      select() { return this; }, eq() { return this; }, limit() { return this; },
      maybeSingle() {
        return { data: table === 'members' ? { role: 'member' } : {
          enabled: true, backup_hour: (new Date().getUTCHours() + 8) % 24,
        } };
      },
      single() { return { data: null as null }; },
      insert: history,
      update() { update(); return { not: () => ({ count: 1 }) }; },
    }),
    storage: { from: () => ({ upload }) },
  };
  new Function('Deno', 'createClient', 'BACKUP_PAGE_SIZE', 'backupTables', 'finishSnapshot', js)(
    runtime, () => client, pageSize, snapshot.backupTables, snapshot.finishSnapshot,
  );
  const run = (manual = true, token = 'fixture') => handler(new Request('https://example.com', {
    method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({ manual }),
  }));
  return { run, rows, store, history, update, upload, rpc };
}

describe('Docker manual and scheduled team backup', () => {
  it.each([0, 1, 999, 1000, 1001, 2501, 10000])('exports all %i rows and verifies the actual IDs', async n => {
    const { run, store, rows, history, update } = fixture(n);
    const result = await run();
    expect(result.status).toBe(200);
    const body = await result.json();
    expect(body.totalRecords).toBe(n);
    const saved = JSON.parse(store.get(body.filename)!);
    expect(saved.tasks).toEqual(rows);
    expect(await snapshot.verifySnapshot(saved)).toBe('verified');
    expect(history).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
  });

  it.each(['inventory', 'disconnect', 'read', 'short', 'duplicate', 'change', 'upload', 'history'])(
    'rejects %s without replacing the previous usable object or advancing the schedule', async fail => {
      const { run, store, history, upload, update } = fixture(2501, fail);
      const response = await run(false);
      expect(response.status).toBe(500);
      expect(store.get('prior.json')).toBe('unchanged');
      if (fail !== 'history') expect(history).not.toHaveBeenCalled();
      if (!['upload', 'history'].includes(fail)) expect(upload).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    },
  );

  it('gives simultaneous runs distinct names and advances scheduled history only', async () => {
    const { run, store, update } = fixture(1001);
    const results = await Promise.all([run(), run(false)]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    expect(store.size).toBe(3);
    expect(update).toHaveBeenCalledOnce();
  });

  it('does not accept member sessions for manual or scheduled work', async () => {
    const { run, rpc } = fixture(0);
    expect((await run(true, 'member')).status).toBe(403);
    expect((await run(false, 'member')).status).toBe(403);
    expect((await run(false, '')).status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('validates content as well as counts and preserves legacy recognition', async () => {
    const { run, store } = fixture(1);
    const response = await run();
    const saved = JSON.parse(store.get((await response.json()).filename)!);
    saved.tasks[0].title = 'changed';
    await expect(snapshot.verifySnapshot(saved)).rejects.toThrow(/checksum/);
    expect(await snapshot.verifySnapshot({ tasks: [] })).toBe('legacy');
  });
});
