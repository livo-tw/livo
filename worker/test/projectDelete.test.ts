// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { prepareAuthSession } from '../src/auth';
import { DEMO_BLOCKED_MESSAGE, type AppContext, type AuthCtx, type Ctx, type Env } from '../src/env';
import { deleteProject, MOST_LOOKS } from '../src/projectDelete';
import { handleRpc } from '../src/rpc';

// Real schema.sql triggers and foreign keys on node:sqlite. A batch is one transaction, as in D1.
describe('deleting a project on the cloud server', () => {
  let db: DatabaseSync;
  let announced: Array<{ table: string; eventType: string; old: Record<string, unknown> | null }>;
  let pending: Promise<unknown>[];
  /** What somebody else does between the look and the deletion. */
  let meanwhile: (() => void) | undefined;
  let removed: string[], aborted: string[];
  /** The answer to the deletion never arrives. */
  let lost: boolean;

  const kept = ['tasks', 'comments', 'task_specs', 'approval_rules', 'approval_requests', 'kb_pages', 'qa_issues', 'qa_comments', 'qa_events', 'qa_attachments', 'qa_upload_sessions', 'qa_upload_parts', 'qa_slack_links', 'qa_commands', 'notifications', 'projects', 'activity_logs', 'sprint_task_history'];
  const counts = () => Object.fromEntries(kept.map(table => [table, Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n)]));

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys=ON');
    db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    db.exec(`INSERT INTO workspaces(id,name) VALUES('ws-a','A'),('ws-b','B');
      INSERT INTO auth_users(id,email) VALUES('auth-owner','owner@example.com'),('auth-admin','admin@example.com'),('auth-b','b@example.com');
      INSERT INTO members(workspace_id,id,name,avatar,role,email,auth_id) VALUES
        ('ws-a','owner','Owner','','super_admin','owner@example.com','auth-owner'),
        ('ws-a','admin','Admin','','admin','admin@example.com','auth-admin'),
        ('ws-b','owner-b','B','','super_admin','b@example.com','auth-b');
      INSERT INTO product_lines(workspace_id,id,name) VALUES('ws-a','line','Line'),('ws-b','line-b','Line');
      INSERT INTO projects(workspace_id,id,line_id,name,key) VALUES('ws-a','doomed','line','Doomed','DOOM'),('ws-a','safe','line','Safe','SAFE'),('ws-b','foreign','line-b','Foreign','FOR');
      INSERT INTO statuses(workspace_id,id,name) VALUES('ws-a','todo','To do'),('ws-a','done','Done'),('ws-b','todo-b','To do');
      INSERT INTO sprints(workspace_id,id,name,is_active) VALUES('ws-a','sprint','Sprint',1);
      INSERT INTO tasks(workspace_id,id,task_key,project_id,title,status_id,creator_id,sprint_id) VALUES
        ('ws-a','one','DOOM-1','doomed','One','todo','owner','sprint'),('ws-a','two','DOOM-2','doomed','Two','done','owner',NULL),
        ('ws-a','kept','SAFE-1','safe','Kept','todo','owner',NULL),('ws-b','far','FOR-1','foreign','Far','todo-b','owner-b',NULL);
      INSERT INTO tasks(workspace_id,id,task_key,project_id,parent_task_id,title,status_id,creator_id) VALUES('ws-a','child','DOOM-3','doomed','one','Child','todo','owner');
      INSERT INTO comments(workspace_id,id,task_id,user_id,content) VALUES('ws-a','c1','one','owner','a'),('ws-a','c2','child','owner','b'),('ws-a','c3','kept','owner','c');
      INSERT INTO task_specs(workspace_id,id,task_id,background) VALUES('ws-a','s1','one','a');
      INSERT INTO task_dependencies(workspace_id,id,task_id,depends_on_task_id) VALUES('ws-a','d1','kept','one');`);
    announced = []; pending = []; removed = []; aborted = []; meanwhile = undefined; lost = false;
  });
  afterEach(() => { db.close(); vi.unstubAllGlobals(); });

  /** Rows the application itself would never write like this: the triggers look away. */
  function quietly(sql: string) {
    const triggers = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all() as Array<{ name: string; sql: string }>;
    for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
    db.exec(sql);
    for (const trigger of triggers) db.exec(trigger.sql);
  }
  const env = () => {
    const statement = (sql: string, args: unknown[] = []) => ({
      bind: (...params: unknown[]) => statement(sql, params),
      all: async () => ({ results: db.prepare(sql).all(...args as never[]), success: true }),
      first: async () => db.prepare(sql).get(...args as never[]) ?? null,
      run: async () => db.prepare(sql).run(...args as never[]),
      execute: () => ({ results: db.prepare(sql).all(...args as never[]), success: true }),
    });
    return {
      DB: { prepare: (sql: string) => statement(sql), batch: async (list: Array<{ execute: () => unknown }>) => {
        meanwhile?.();
        db.exec('BEGIN');
        let out: unknown[];
        try { out = list.map(item => item.execute()); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
        if (lost) throw new Error('D1_ERROR: Network connection lost.');
        return out;
      } },
      ATTACHMENTS: { delete: async (keys: string[]) => { removed.push(...keys); }, resumeMultipartUpload: (key: string) => ({ abort: async () => { aborted.push(key); } }) },
      REALTIME: { idFromName: (name: string) => name, get: () => ({ fetch: async (_url: string, init: RequestInit) => { announced.push(...JSON.parse(String(init.body))); return new Response('ok'); } }) },
    } as unknown as Env;
  };
  const as = (id: string, role: string, workspaceId = 'ws-a'): AuthCtx => ({ userId: `auth-${id === 'owner-b' ? 'b' : id}`, email: `${id}@example.com`, member: { id, role, email: `${id}@example.com`, name: id, workspaceId } });
  const owner = as('owner', 'super_admin');
  const ask = (expected?: number | null, who = owner, project = 'doomed', bugs = 0) => deleteProject(env(), { waitUntil: (work: Promise<unknown>) => { pending.push(work); } } as Ctx, who,
    { p_project_id: project, ...(expected === undefined ? {} : { p_expected_tasks: expected, ...(expected === null ? {} : { p_expected_bugs: bugs }) }) });
  const nothing = { deleted: false, missing: false, tasks: 3, pages: 0, hidden_pages: 0, releases: 0, approvals: 0, moved_approvals: 0, bugs: 0, too_large: false };
  const page = (id: string, more: Record<string, string> = {}) => {
    const row = { workspace_id: 'ws-a', id, title: 'Page', project_id: 'doomed', created_by: 'owner', updated_by: 'owner', ...more };
    quietly(`INSERT INTO kb_pages(${Object.keys(row).join(',')}) VALUES(${Object.values(row).map(value => `'${value}'`).join(',')});`);
  };
  /** Refused with the reason, and every row is still there. */
  async function stands(reason: Partial<typeof nothing>, expected = 3) {
    const before = counts();
    expect(await ask()).toEqual({ ...nothing, ...reason });
    expect(await ask(expected)).toEqual({ ...nothing, ...reason });
    expect(counts()).toEqual(before);
    expect(announced).toEqual([]);
  }

  it('only looks until a number of tasks is confirmed', async () => {
    const before = counts();
    expect(await ask()).toEqual(nothing);
    expect(await ask(null)).toEqual(nothing);
    expect(counts()).toEqual(before);
  });

  it('deletes the project with its tasks and what belongs to them, and tells the open pages once', async () => {
    db.exec(`INSERT INTO qa_project_coordination(workspace_id,id,coordinator_id,version,updated_by,updated_at) VALUES('ws-a','doomed','admin',1,'owner','now')`);
    expect(await ask(3)).toEqual({ ...nothing, deleted: true });
    await Promise.all(pending);
    expect(counts()).toMatchObject({ tasks: 2, comments: 1, task_specs: 0, projects: 2, activity_logs: 1 });
    expect(db.prepare('SELECT id FROM tasks ORDER BY id').all().map(row => row.id)).toEqual(['far', 'kept']);
    expect(db.prepare('SELECT count(*) AS n FROM qa_project_coordination').get()!.n).toBe(0);
    expect(db.prepare('SELECT user_id,action,target_type,detail FROM activity_logs').get()).toEqual({ user_id: 'owner', action: 'delete_project', target_type: 'project', detail: 'Doomed (DOOM)' });
    // The sprint still knows that the task was in it.
    expect(db.prepare("SELECT outcome FROM sprint_task_history WHERE task_id='one'").get()!.outcome).toBe('removed');
    expect(announced.map(event => [event.table, event.eventType, event.old?.id])).toEqual([['projects', 'DELETE', 'doomed'], ['activity_logs', 'INSERT', undefined]]);
    expect(await ask(3)).toMatchObject({ deleted: false, missing: true });
  });
  it('writes the line for the activity log in the words of the person', async () => {
    await deleteProject(env(), { waitUntil: () => {} } as unknown as Ctx, owner, { p_project_id: 'doomed', p_expected_tasks: 3, p_expected_bugs: 0, p_detail: 'Doomed, 3 tasks, 0 bugs' });
    expect(db.prepare('SELECT detail FROM activity_logs').all()).toEqual([{ detail: 'Doomed, 3 tasks, 0 bugs' }]);
  });

  it('deletes a project whose approvals are finished', async () => {
    quietly(`INSERT INTO approval_rules(workspace_id,id,project_id,from_status,to_status,created_by) VALUES('ws-a','rule','doomed','todo','done','owner');
      INSERT INTO approval_requests(workspace_id,id,rule_id,task_id,requested_by,from_status,to_status,status) VALUES('ws-a','request','rule','one','owner','todo','done','approved');`);
    expect(await ask(3)).toEqual({ ...nothing, deleted: true });
    expect(counts()).toMatchObject({ tasks: 2, approval_rules: 0, approval_requests: 0, projects: 2 });
  });

  it('is stopped by a page, and says only how many of them the person cannot see', async () => {
    page('open'); page('draft', { private_draft_owner_id: 'admin', created_by: 'admin' });
    await stands({ pages: 2, hidden_pages: 1 });
    expect(JSON.stringify(await ask())).not.toMatch(/admin|draft/);
  });
  it('is stopped by a release', async () => {
    quietly(`INSERT INTO release_batches(workspace_id,id,title,owner_id,status,version,revision,data,updated_at) VALUES('ws-a','batch','R','owner','draft',1,1,'{}','now');
      INSERT INTO release_batch_projects(workspace_id,batch_id,project_id) VALUES('ws-a','batch','doomed');
      INSERT INTO release_batch_tasks(workspace_id,batch_id,task_id) VALUES('ws-a','batch','one');`);
    await stands({ releases: 1 });
  });
  it('is stopped by a task that waits for an approval', async () => {
    quietly(`INSERT INTO approval_rules(workspace_id,id,project_id,from_status,to_status,created_by) VALUES('ws-a','rule','doomed','todo','done','owner');
      INSERT INTO approval_requests(workspace_id,id,rule_id,task_id,requested_by,from_status,to_status,status) VALUES('ws-a','request','rule','one','owner','todo','done','pending');`);
    await stands({ approvals: 1 });
  });
  it('is stopped by the approval history of a task that moved to another project', async () => {
    quietly(`INSERT INTO approval_rules(workspace_id,id,project_id,from_status,to_status,created_by) VALUES('ws-a','rule','doomed','todo','done','owner');
      INSERT INTO approval_requests(workspace_id,id,rule_id,task_id,requested_by,from_status,to_status,status) VALUES('ws-a','request','rule','kept','owner','todo','done','approved');`);
    await stands({ moved_approvals: 1 });
  });
  const bug = (id = 'bug', project = 'doomed', state = 'new') => quietly(`INSERT INTO qa_issues(workspace_id,id,project_id,state,reporter_id,title,version,updated_at,data) VALUES('ws-a','${id}','${project}','${state}','owner','Bug',1,'now',
    json_object('id','${id}','workspaceId','ws-a','projectId','${project}','version',1,'state','${state}'));
    INSERT INTO qa_comments(workspace_id,id,issue_id,actor_id,body,created_at) VALUES('ws-a','comment-${id}','${id}','owner','a','now');
    INSERT INTO qa_events(workspace_id,id,issue_id,actor_id,type,detail,version,created_at) VALUES('ws-a','event-${id}','${id}','owner','created','',1,'now');
    INSERT INTO qa_attachments(workspace_id,id,issue_id,uploaded_by,file_name,mime_type,size,storage_key,comment_id,created_at) VALUES('ws-a','file-${id}','${id}','owner','a.png','image/png',100,'qa/${id}/a','comment-${id}','now');
    INSERT INTO qa_attachments(workspace_id,id,issue_id,uploaded_by,file_name,mime_type,size,storage_key,created_at,restored_by) VALUES('ws-a','old-${id}','${id}','owner','b.png','image/png',1000,'qa/${id}/b','now','owner');
    INSERT INTO qa_upload_sessions(workspace_id,id,issue_id,actor_id,file_name,mime_type,expected_size,storage_key,multipart_id,state,created_at,expires_at) VALUES
      ('ws-a','file-${id}','${id}','owner','a.png','image/png',100,'qa/${id}/a','done','complete','now','later'),('ws-a','half-${id}','${id}','owner','c.png','image/png',100,'qa/${id}/c','open','uploading','now','later');
    INSERT INTO qa_upload_parts(workspace_id,upload_id,part_number,size,digest,lease_token,claimed_at) VALUES('ws-a','half-${id}',1,10,'x','x',1);
    INSERT INTO qa_slack_links(workspace_id,id,issue_id,team_id,channel_id,thread_ts,card_ts,created_at) VALUES('ws-a','slack-${id}','${id}','T','C','1-${id}','2','now');
    INSERT INTO qa_commands(workspace_id,id,issue_id,actor_id,actor_role,expected_version,operation,request_hash,issue_data,result_json,created_at) VALUES('ws-a','command-${id}','${id}','owner','super_admin',0,'create','x','{}','{}','now');
    INSERT INTO notifications(workspace_id,id,recipient_id,sender_id,type,content) VALUES('ws-a','notice-${id}','owner','admin','qa_update','{"issueId":"${id}"}'),('ws-a','broken-${id}','owner','admin','qa_update','no json, but ${id}');`);
  it('takes the bugs along, closed ones too, and leaves every one of another project', async () => {
    bug(); bug('closed', 'doomed', 'closed'); bug('other', 'safe');
    quietly("UPDATE workspaces SET storage_used_bytes=5000 WHERE id='ws-a'");
    const before = counts();
    // The person has to have seen how many.
    expect(await ask(3)).toEqual({ ...nothing, bugs: 2 });
    expect(await ask(3, owner, 'doomed', 1)).toEqual({ ...nothing, bugs: 2 });
    expect(counts()).toEqual(before);
    expect(await ask(3, owner, 'doomed', 2)).toEqual({ ...nothing, bugs: 2, deleted: true });
    await Promise.all(pending);
    for (const table of ['qa_issues', 'qa_comments', 'qa_events', 'qa_slack_links', 'qa_commands', 'qa_upload_parts']) expect([table, counts()[table]]).toEqual([table, 1]);
    expect(counts()).toMatchObject({ qa_attachments: 2, qa_upload_sessions: 2, notifications: 4 });
    expect(db.prepare("SELECT count(*) AS n FROM qa_issues q JOIN qa_comments c ON c.issue_id=q.id JOIN qa_attachments a ON a.issue_id=q.id WHERE q.id='other'").get()!.n).toBe(2);
    // One file of each bug was counted. The one that a restore had brought back never was.
    expect(db.prepare("SELECT storage_used_bytes AS n FROM workspaces WHERE id='ws-a'").get()!.n).toBe(4800);
    expect(removed.sort()).toEqual(['qa/bug/a', 'qa/bug/b', 'qa/bug/c', 'qa/closed/a', 'qa/closed/b', 'qa/closed/c']);
    expect(aborted.sort()).toEqual(['qa/bug/c', 'qa/closed/c']);
    // One line, whatever went with it.
    expect(counts().activity_logs).toBe(before.activity_logs! + 1);
  });
  it('keeps the files of the bugs when the deletion is refused', async () => {
    bug(); page('open');
    expect(await ask(3, owner, 'doomed', 1)).toMatchObject({ deleted: false, bugs: 1, pages: 1 });
    expect(removed).toEqual([]);
  });
  // The database looks through the rows of every team it keeps, so those of another one count as well.
  it.each([['ws-a', 'owner', 'one'], ['ws-b', 'owner-b', 'far']])('is stopped when it would keep everybody waiting for too long (history of %s)', async (ws, actor, task) => {
    const rows = 300, tasks = Math.ceil(MOST_LOOKS / rows);
    // The number of tasks comes from the answer: a table of a million rows would only slow this down.
    const real = env(), prepare = real.DB.prepare.bind(real.DB);
    quietly(`WITH RECURSIVE n(i) AS(SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<=${rows}) INSERT INTO task_work_events(workspace_id,id,command_id,actor_id,task_id,operation,created_at) SELECT '${ws}','e'||i,'c'||i,'${actor}','${task}','x','now' FROM n;`);
    (real.DB as { prepare: unknown }).prepare = (sql: string) => prepare(sql.replace('(SELECT count(*) FROM tasks WHERE workspace_id=?1 AND project_id=?2) AS tasks', `${tasks} AS tasks`));
    const before = counts();
    expect(await deleteProject(real, { waitUntil: () => {} } as unknown as Ctx, owner, { p_project_id: 'doomed', p_expected_tasks: tasks, p_expected_bugs: 0 })).toMatchObject({ deleted: false, too_large: true });
    expect(counts()).toEqual(before);
  });

  it('changes nothing when the number of tasks is not the confirmed one any more', async () => {
    await stands({}, 2);
    await stands({}, 4);
  });
  it.each<[string, () => void, Partial<typeof nothing>]>([
    ['a page', () => page('late'), { pages: 1 }],
    ['a bug', () => bug(), { bugs: 1 }],
    ['a task', () => db.exec("INSERT INTO tasks(workspace_id,id,task_key,project_id,title,status_id,creator_id) VALUES('ws-a','late','DOOM-9','doomed','Late','todo','owner')"), { tasks: 4 }],
  ])('deletes nothing when somebody adds %s after the look', async (_what, add, reason) => {
    const before = counts();
    meanwhile = add;
    expect(await ask(3)).toEqual({ ...nothing, ...reason });
    const rows = (all: Record<string, number>) => [all.tasks, all.kb_pages, all.qa_issues, all.comments, all.projects, all.activity_logs];
    const added = ['tasks', 'pages', 'bugs'].map(name => name in reason ? 1 : 0);
    expect(rows(counts())).toEqual(rows(before).map((n, index) => n! + (added[index] ?? 0)));
    expect(announced).toEqual([]);
  });
  it('deletes nothing for a person who has just lost the role', async () => {
    const before = counts();
    meanwhile = () => db.exec("UPDATE members SET role='admin' WHERE id='owner'");
    await expect(ask(3)).rejects.toMatchObject({ message: 'project_delete_forbidden', status: 403 });
    expect(counts()).toEqual(before);
  });
  it('says that it is done when only the answer of the database got lost', async () => {
    lost = true;
    expect(await ask(3)).toEqual({ ...nothing, deleted: true });
    expect(counts()).toMatchObject({ tasks: 2, projects: 2 });
  });

  it('is for the super admin of the same company', async () => {
    const before = counts();
    await expect(ask(3, as('admin', 'admin'))).rejects.toMatchObject({ message: 'project_delete_forbidden', status: 403 });
    // The role is read again, whatever the session still says.
    await expect(ask(undefined, as('admin', 'super_admin'))).rejects.toMatchObject({ message: 'project_delete_forbidden', status: 403 });
    expect(await ask(3, as('owner-b', 'super_admin', 'ws-b'))).toEqual({ ...nothing, tasks: 0, missing: true });
    expect(await ask(1, owner, 'foreign')).toEqual({ ...nothing, tasks: 0, missing: true });
    expect(counts()).toEqual(before);
  });
  it.each([[{}], [{ p_project_id: '' }], [{ p_project_id: 'doomed', p_expected_tasks: -1 }], [{ p_project_id: 'doomed', p_expected_tasks: '3' }], [{ p_project_id: 'doomed', more: 1 }], [{ p_project_id: 'doomed', p_expected_tasks: 3 }], [{ p_project_id: 'doomed', p_expected_bugs: 3 }], [{ p_project_id: 'doomed', p_expected_tasks: 3, p_expected_bugs: 0, p_detail: 1 }]])('refuses %j', async args => {
    await expect(deleteProject(env(), { waitUntil: () => {} } as unknown as Ctx, owner, args)).rejects.toMatchObject({ message: 'project_delete_invalid', status: 400 });
  });

  it('is not for the public demo, whose bugs no reset brings back', async () => {
    db.exec(`INSERT INTO auth_users(id,email) VALUES('auth-demo','demo@example.com');
      INSERT INTO members(id,name,avatar,role,email,auth_id) VALUES('demo','Demo','','super_admin','demo@example.com','auth-demo');
      INSERT INTO product_lines(id,name) VALUES('demo-line','Line');INSERT INTO projects(id,line_id,name,key) VALUES('demo-project','demo-line','Demo','DEMO');`);
    const instance = { ...env(), JWT_SECRET: 'only-for-this-test-0123456789abcdef', DEMO_MODE: '1' } as Env, app = new Hono<AppContext>();
    app.post('/rpc/:fn', c => handleRpc(c, c.req.param('fn')));
    const send = async (id: string, email: string, body: Record<string, unknown>) => {
      const { session } = await prepareAuthSession(instance, id, email);
      const response = await app.request('/rpc/livo_project_delete', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${session.access_token}` }, body: JSON.stringify(body) },
        instance, { waitUntil: (work: Promise<unknown>) => { pending.push(work); }, passThroughOnException: () => {} } as never);
      return [response.status, await response.json()];
    };
    const before = counts();
    for (const more of [{}, { p_expected_tasks: 0, p_expected_bugs: 0 }]) expect(await send('auth-demo', 'demo@example.com', { p_project_id: 'demo-project', ...more }))
      .toEqual([403, { data: null, error: { code: 'demo_blocked', message: DEMO_BLOCKED_MESSAGE } }]);
    expect(counts()).toEqual(before);
    // The teams next to it on the same server are not the demo.
    expect(await send('auth-owner', 'owner@example.com', { p_project_id: 'doomed', p_expected_tasks: 3, p_expected_bugs: 0 })).toEqual([200, { data: { ...nothing, deleted: true }, error: null }]);
    await Promise.all(pending);
  });

  it('tells the webhooks which tasks are gone', async () => {
    quietly("INSERT INTO webhook_configs(workspace_id,id,url,events,secret,enabled) VALUES('ws-a','hook','https://hooks.example.com/in','[\"task_deleted\"]','secret',1)");
    const sent = vi.fn(async (_url: string, _init: RequestInit) => new Response('ok'));
    vi.stubGlobal('fetch', sent);
    await ask(3);
    await Promise.all(pending);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(sent.mock.calls[0]![1].body))).toMatchObject({ event: 'task_deleted', data: expect.arrayContaining([{ workspace_id: 'ws-a', id: 'one', task_key: 'DOOM-1', project_id: 'doomed' }]) });
  });
});
