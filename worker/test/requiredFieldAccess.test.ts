// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runQuery } from '../src/db';
import type { QueryRequest } from '../src/protocol';
import { backendAccessFixture } from './backendAccessFixture';

describe('required field settings in separate workspaces', () => {
  let f: ReturnType<typeof backendAccessFixture>;
  beforeEach(() => {
    f = backendAccessFixture();
    Object.assign(f.env, { REALTIME: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response('ok') }),
    } });
    f.db.exec(`
      INSERT INTO product_lines(workspace_id,id,name) VALUES('access-a','line','Example');
      INSERT INTO projects(workspace_id,id,line_id,name,key) VALUES('access-a','project','line','Example','EX');
      INSERT INTO custom_fields(workspace_id,id,project_id,field_name,field_type)
        VALUES('access-a','field','project','Example field','text');
      INSERT INTO system_settings(workspace_id,key,value,updated_at)
        VALUES ('access-a','required_fields','{"notes":false}','2026-12-01T00:00:00Z'),
               ('access-b','required_fields','{"notes":false}','2026-12-01T00:00:00Z');
    `);
  });
  afterEach(() => f.db.close());
  const query = (id: string, request: QueryRequest) => runQuery(f.env, { waitUntil() {} }, f.auth(id), request);
  const builtin = (): QueryRequest => ({
    table: 'system_settings', op: 'update', values: { value: { notes: true }, updated_at: '2026-12-02T00:00:00Z' },
    filters: [{ col: 'key', op: 'eq', val: 'required_fields' }, { col: 'updated_at', op: 'eq', val: '2026-12-01T00:00:00Z' }],
    cols: 'key', maybeSingle: true,
  });
  const custom = (): QueryRequest => ({
    table: 'custom_fields', op: 'update', values: { is_required: true },
    filters: [{ col: 'id', op: 'eq', val: 'field' }, { col: 'project_id', op: 'eq', val: 'project' }, { col: 'is_required', op: 'eq', val: false }],
    cols: 'id', maybeSingle: true,
  });
  it.each(['admin', 'super'])('confirms conditional writes for %s in a new session without editing another workspace', async actor => {
    expect(await query(actor, builtin())).toMatchObject({ data: { key: 'required_fields' }, error: null });
    expect(await query(actor, custom())).toMatchObject({ data: { id: 'field' }, error: null });
    expect((await query(actor, builtin())).data).toBeNull();
    expect((await query(actor, custom())).data).toBeNull();
    const read = (id: string) => query(id, {
      table: 'system_settings', op: 'select', cols: 'value', filters: [{ col: 'key', op: 'eq', val: 'required_fields' }], maybeSingle: true,
    });
    expect((await read('member')).data).toEqual({ value: { notes: true } });
    expect((await read('foreign')).data).toEqual({ value: { notes: false } });
    expect((await query('member', { table: 'custom_fields', op: 'select', cols: 'is_required' })).data).toEqual([{ is_required: true }]);
    expect((await query('foreign', { table: 'custom_fields', op: 'select', cols: 'is_required' })).data).toEqual([]);
  });
  it.each([
    ['member', 'SELECT 1'],
    ['admin', "UPDATE members SET role='member' WHERE id='admin'"],
    ['admin', "UPDATE members SET is_active=0 WHERE id='admin'"],
    ['admin', "UPDATE members SET auth_id=NULL WHERE id='admin'"],
    ['super', "UPDATE auth_users SET banned=1 WHERE id='login-super'"],
  ])('refuses stale privileges for %s after %s', async (actor, sql) => {
    f.db.exec(sql);
    expect((await query(actor, custom())).error?.code).toBe('42501');
    expect((await query(actor, builtin())).error?.code).toBe('42501');
    expect(f.db.prepare('SELECT is_required FROM custom_fields').get()).toMatchObject({ is_required: 0 });
  });
});
