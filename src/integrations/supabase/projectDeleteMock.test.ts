import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/qa/demoIssues', () => ({ demoIssues: new Map([['b1', { issue: { id: 'b1', projectId: 'p1' } }], ['b2', { issue: { id: 'b2', projectId: 'p2' } }]]) }));
import { demoIssues } from '@/lib/qa/demoIssues';
import { projectDeleteMock } from './projectDeleteMock';

// The demo has no database, so this has to do what the foreign keys do elsewhere.
type Store = Parameters<typeof projectDeleteMock>[0];
let db: Store;
const run = (args: Record<string, unknown> = {}, authId = 'auth-boss') => projectDeleteMock(db, authId, { p_project_id: 'p1', ...args });
beforeEach(() => {
  db = {
    members: [{ id: 'boss', auth_id: 'auth-boss', role: 'super_admin', is_active: true }, { id: 'pm', auth_id: 'auth-pm', role: 'admin', is_active: true }],
    projects: [{ id: 'p1', name: 'One', key: 'ONE' }, { id: 'p2', name: 'Two', key: 'TWO' }],
    tasks: [{ id: 't1', project_id: 'p1' }, { id: 't2', project_id: 'p1', parent_task_id: 't1' }, { id: 't3', project_id: 'p2' }],
    comments: [{ id: 'c1', task_id: 't1' }, { id: 'c3', task_id: 't3' }],
    task_dependencies: [{ id: 'd1', task_id: 't3', depends_on_task_id: 't1' }],
    approval_rules: [{ id: 'r1', project_id: 'p1' }], approval_requests: [], kb_pages: [], sprints: [], activity_logs: [],
  };
});

describe('deleting a project in the demo', () => {
  it('only looks until the numbers come back with the request', () => {
    const before = structuredClone(db);
    expect(run()).toMatchObject({ deleted: false, missing: false, tasks: 2, bugs: 1, pages: 0, approvals: 0 });
    expect(run({ p_expected_tasks: 1, p_expected_bugs: 1 })).toMatchObject({ deleted: false, tasks: 2 });
    expect(db).toEqual(before);
    expect(demoIssues.size).toBe(2);
  });
  it.each([
    ['approvals', () => { db.approval_requests.push({ id: 'a1', task_id: 't1', rule_id: 'r1', status: 'pending' }); }],
    ['moved_approvals', () => { db.approval_requests.push({ id: 'a1', task_id: 't3', rule_id: 'r1', status: 'approved' }); }],
    ['pages', () => { db.kb_pages.push({ id: 'k1', project_id: 'p1', title: 'Page', access_policy: null }); }],
  ])('keeps everything because of %s', (name, add) => {
    add();
    const before = structuredClone(db);
    expect(run({ p_expected_tasks: 2, p_expected_bugs: 1 })).toMatchObject({ deleted: false, [name]: 1 });
    expect(db).toEqual(before);
  });
  it('is for super admins', () => { expect(() => run({}, 'auth-pm')).toThrow('project_delete_forbidden'); });
  it('takes the tasks and bugs along and nothing of another project', () => {
    expect(run({ p_expected_tasks: 2, p_expected_bugs: 1, p_detail: 'note' })).toMatchObject({ deleted: true });
    expect(db).toMatchObject({ projects: [{ id: 'p2' }], tasks: [{ id: 't3' }], comments: [{ id: 'c3' }], task_dependencies: [], approval_rules: [] });
    expect(db.activity_logs).toMatchObject([{ user_id: 'boss', action: 'delete_project', detail: 'note' }]);
    expect([...demoIssues.keys()]).toEqual(['b2']);
    expect(run()).toMatchObject({ missing: true });
  });
});
