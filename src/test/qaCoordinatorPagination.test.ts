// @vitest-environment node
import { afterEach, describe, it, vi, expect } from 'vitest';
import { createQaService } from '../../docker/volumes/functions/qa/service';

const auth = '10000000-0000-0000-0000-000000000001';
const settings: Record<string, string> = { SUPABASE_URL: 'https://db.example.com' };
const service = () => createQaService({ get: key => settings[key] }, 'example-session');
function fixture(opts: { fail?: boolean; drift?: boolean; duplicate?: boolean } = {}) {
  const projects = Array.from({ length: 1001 }, (_, i) => ({ id: 'project-' + String(i).padStart(5, '0') }));
  const calls: URL[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input), q = url.searchParams;
    calls.push(url);
    if (url.pathname === '/auth/v1/user') return Response.json({ id: auth });
    if (url.pathname === '/rest/v1/system_settings') return Response.json([{ value: { qa: true } }]);
    if (url.pathname === '/rest/v1/members') return Response.json([{ id: 'member', role: 'member', auth_id: auth, is_active: true }]);
    let source = projects;
    if (url.pathname === '/rest/v1/qa_project_coordination') {
      expect(q.get('workspace_id')).toBe('eq.default');
      expect(q.get('coordinator_id')).toBe('eq.member');
    } else if (url.pathname === '/rest/v1/projects') {
      expect(q.get('is_archived')).toBe('eq.false');
      const ids = q.get('id')!.slice(4, -1).split(',');
      source = projects.filter(row => ids.includes(row.id) && row.id !== projects[2].id);
    } else throw new Error('Unexpected path');
    const offset = Number(q.get('offset') ?? 0);
    if (opts.fail && offset) return Response.json({}, { status: 503 });
    const size = Math.min(37, Number(q.get('limit') ?? 1000));
    const rows = source.slice(offset, offset + size);
    if (opts.duplicate && offset > 0) rows[0] = source[0];
    const count = source.length + Number(Boolean(opts.drift && offset));
    const range = rows.length ? offset + '-' + (offset + rows.length - 1) : '*';
    return Response.json(rows, { headers: { 'Content-Range': range + '/' + count } });
  }));
  return { projects, calls };
}
afterEach(() => vi.unstubAllGlobals());
describe('QA coordinator project pagination', () => {
  it('reads every assigned open project even with a server cap below the batch size', async () => {
    const { projects, calls } = fixture();
    const result = await service().handle({ action: 'my_coordination' });
    expect(result.projectIds).toEqual(projects.map(row => row.id).filter(id => id !== projects[2].id));
    expect(calls.filter(u => u.pathname === '/rest/v1/projects').every(u => u.searchParams.get('id')!.split(',').length <= 40)).toBe(true);
  });
  it.each([{ fail: true }, { drift: true }, { duplicate: true }])('rejects incomplete reads %j', async opts => {
    fixture(opts);
    await expect(service().handle({ action: 'my_coordination' })).rejects.toBeDefined();
  });
});
