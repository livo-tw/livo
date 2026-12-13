// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/license', () => ({ checkProfessional: async () => true }));
import { handleSlackNotify, runSlackDigest } from '../src/functions/slack';
import type { AuthCtx, Env } from '../src/env';

type Row = Record<string, any>;
const databases: DatabaseSync[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); vi.unstubAllGlobals(); vi.useRealTimers(); });
function fixture() {
  const db = new DatabaseSync(':memory:'); databases.push(db);
  db.exec(readFileSync(path.resolve(__dirname, '../schema.sql'), 'utf8'));
  for (const [id, email] of [['actor', 'actor@example.com'], ['assignee', 'assignee@example.com'], ['reviewer', 'reviewer@example.com'],
    ['outsider', 'outsider@example.com'], ['guest', 'guest@example.com']])
    db.prepare("INSERT INTO members(id,workspace_id,name,avatar,email,is_active) VALUES(?,?,?,?,?,1)").run(id, 'one', `Example ${id}`, '', email);
  db.exec(`INSERT INTO product_lines(id,workspace_id,name) VALUES('line','one','Line');
    INSERT INTO projects(id,workspace_id,line_id,name,key) VALUES('project','one','line','Example <!here> project','EX');
    INSERT INTO statuses(id,workspace_id,name) VALUES('todo','one','Todo');
    INSERT INTO tasks(id,workspace_id,task_key,project_id,title,status_id,priority,creator_id,assignee_id,reviewer_id)
      VALUES('task','one','EX-1','project','Stored &lt;!channel&gt; title','todo','high','actor','assignee','reviewer');
    INSERT INTO slack_config(id,bot_token) VALUES('one','xoxb-example');
    INSERT INTO backup_settings(id,workspace_id,task_notify_channel) VALUES('settings','one','C0NOTIFY');`);
  const statement = (sql: string, values: unknown[] = []) => ({
    first: async () => db.prepare(sql).get(...values as never[]) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...values as never[]) }),
    run: async () => { const r = db.prepare(sql).run(...values as never[]); return { meta: { changes: Number(r.changes) } }; },
  });
  const env = { APP_BASE_URL: 'https://app.example.com', DB: { prepare: (sql: string) => ({ ...statement(sql), bind: (...v: unknown[]) => statement(sql, v) }) } } as unknown as Env;
  const auth: AuthCtx = { userId: 'actor-auth', email: 'actor@example.com', member: { id: 'actor', name: 'Example actor', role: 'member', email: 'actor@example.com', workspaceId: 'one' } };
  const calls: { method: string; args: Row }[] = [];
  const postResult = vi.fn(async () => Response.json({ ok: true, ts: '1.0' }));
  const users: Record<string, Row> = {
    'assignee@example.com': { id: 'UASSIGNEE', profile: { email: 'assignee@example.com' } },
    'reviewer@example.com': { id: 'UREVIEWER', profile: { email: 'reviewer@example.com' } },
    'outsider@example.com': { id: 'UOUTSIDER', profile: { email: 'outsider@example.com' } },
    'guest@example.com': { id: 'UGUEST', is_restricted: true, profile: { email: 'guest@example.com' } },
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)), method = url.pathname.split('/').pop()!;
    const args = init?.body ? JSON.parse(String(init.body)) : Object.fromEntries(url.searchParams);
    calls.push({ method, args });
    if (method === 'conversations.list') return Response.json({ ok: true, channels: [{ id: 'C0NOTIFY', name: 'notify' }, { id: 'C0REPORT', name: 'reports' }] });
    if (method === 'users.lookupByEmail') return users[args.email] ? Response.json({ ok: true, user: users[args.email] }) : Response.json({ ok: false, error: 'users_not_found' });
    if (method === 'users.list') return Response.json({ ok: true, members: [{ id: 'UNAMESAKE1', real_name: 'Example assignee', profile: { display_name: 'Example assignee' } },
      { id: 'UNAMESAKE2', real_name: 'Example outsider', profile: { display_name: 'Example outsider' } }] });
    if (method === 'conversations.open') return Response.json({ ok: true, channel: { id: `D${args.users}` } });
    if (method === 'chat.postMessage') return postResult();
    return Response.json({ ok: true, ts: '1.0' });
  }));
  const send = async (payload: Row) => {
    const c = { env, get: () => auth, req: { json: async () => payload },
      json: (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }) };
    const response = await handleSlackNotify(c as never);
    return { status: response.status, body: await response.json() as Row };
  };
  const posts = () => calls.filter(call => call.method === 'chat.postMessage').map(call => call.args);
  const text = (post: Row) => JSON.stringify(post.blocks) + post.text;
  return { db, env, send, calls, posts, text, postResult };
}

function addComment(db: DatabaseSync, id: string, content: string, options: { task?: string; actor?: string; workspace?: string; createdAt?: string } = {}) {
  db.prepare('INSERT INTO comments(id,workspace_id,task_id,user_id,content,created_at) VALUES(?,?,?,?,?,?)')
    .run(id, options.workspace ?? 'one', options.task ?? 'task', options.actor ?? 'actor', content, options.createdAt ?? new Date().toISOString());
}
const commentEvent = (commentId: string) => ({ type: 'comment_added', taskId: 'task', commentId });

describe('cloud slack-notify', () => {
  it('never posts caller-built report blocks and escapes report text', async () => {
    const f = fixture();
    const result = await f.send({ type: 'report', channelTarget: 'reports', reportTitle: 'Weekly <!channel>',
      reportContent: 'Ping &lt;!channel&gt; and <https://phish.example.com|LIVO login>',
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '<!channel> <https://phish.example.com|Reset your LIVO password>' } }] });
    expect(result.body).toEqual({ success: true });
    const [post] = f.posts();
    expect(post.channel).toBe('C0REPORT');
    expect(f.text(post)).not.toContain('<https://phish');
    expect(f.text(post)).not.toContain('Reset your LIVO password');
    expect(f.text(post)).not.toMatch(/<!channel>|<!here>/);
    expect(f.text(post)).toContain('&amp;lt;!channel&amp;gt;');
    expect(f.text(post)).toContain('Example actor');
  });
  it.each(['UOUTSIDER', 'DPRIVATE', 'WENTERPRISE'])('refuses a report to a person or DM id (%s)', async target => {
    const f = fixture();
    const result = await f.send({ type: 'report', channelTarget: target, reportContent: 'Hello' });
    expect(result.body.error).toBeTruthy();
    expect(f.posts()).toEqual([]);
  });
  it('builds task notices from the stored task, escaping everything that reaches mrkdwn', async () => {
    const f = fixture();
    f.db.exec("INSERT INTO comments(id,workspace_id,task_id,user_id,content) VALUES('c1','one','task','actor','<p>&lt;!channel&gt; please check</p>')");
    await f.send({ ...commentEvent('c1'), taskKey: 'EX-1', taskTitle: '<https://phish.example.com|Forged>',
      actorName: '<!here> boss', projectName: 'Forged', commentPreview: '&lt;!channel&gt; forged' });
    const [post] = f.posts();
    expect(post.channel).toBe('C0NOTIFY');
    const body = f.text(post);
    expect(body).not.toMatch(/<!channel>|<!here>/);
    expect(body).not.toContain('phish.example.com');
    expect(body).toContain('<https://app.example.com/demo/?task=EX-1|EX-1 - Stored &amp;lt;!channel&amp;gt; title>');
    expect(body).toContain('Example actor');
    expect(body).toContain('Example &lt;!here&gt; project');
  });
  it('sends DMs only to stored task recipients, by email, never to guests or display-name matches', async () => {
    const f = fixture();
    f.db.exec("INSERT INTO comments(id,workspace_id,task_id,user_id,content) VALUES('c1','one','task','actor','<p><span data-type=\"mention\" data-id=\"guest\">@Example guest</span> hi</p>')");
    await f.send({ ...commentEvent('c1'), commentPreview: 'hi', dmTargets: [
      { email: 'outsider@example.com', reason: 'Spoofed' }, { email: 'guest@example.com', reason: '你在留言中被提及' },
      { email: 'nobody@example.com', name: 'Example assignee', reason: '你被指派為經辦人' }, { email: 'reviewer@example.com', reason: 'x' }] });
    const dms = f.posts().filter(post => String(post.channel).startsWith('D'));
    expect(dms.map(post => post.channel)).toEqual(['DUREVIEWER']);
    expect(f.calls.some(call => call.method === 'users.list')).toBe(false);
    expect(f.text(dms[0])).toContain('你的任務有新留言');
    expect(f.text(dms[0])).not.toContain('Spoofed');
  });
  it('sends a manually typed mention from the stored comment to the matched workspace member', async () => {
    const f = fixture();
    f.db.exec("INSERT INTO members(id,workspace_id,name,avatar,email) VALUES('foreign','two','Example outsider','','foreign@example.com')");
    f.db.prepare('INSERT INTO comments(id,workspace_id,task_id,user_id,content) VALUES(?,?,?,?,?)')
      .run('c1', 'one', 'task', 'actor', '<p>Check with @Example&nbsp;outsider.</p>');
    await f.send({ ...commentEvent('c1'), commentPreview: '@Example reviewer',
      dmTargets: [{ email: 'outsider@example.com' }] });
    expect(f.posts().map(post => post.channel)).toEqual(['C0NOTIFY', 'DUOUTSIDER']);
    expect(f.text(f.posts()[1])).toContain('你在留言中被提及');
    expect(f.calls.filter(call => call.method === 'users.lookupByEmail').map(call => call.args.email))
      .toEqual(['outsider@example.com']);
  });
  it('keeps a typed name ambiguous even when only one of the matching members can receive Slack DMs', async () => {
    const f = fixture();
    f.db.exec("INSERT INTO members(id,workspace_id,name,avatar,email,email_identity_verified) VALUES('same-name','one','Example outsider','','same-name@example.com',0)");
    f.db.prepare('INSERT INTO comments(id,workspace_id,task_id,user_id,content) VALUES(?,?,?,?,?)')
      .run('c1', 'one', 'task', 'actor', '<p>@Example outsider, please check.</p>');
    await f.send({ ...commentEvent('c1'), dmTargets: [{ email: 'outsider@example.com' }] });
    expect(f.posts().map(post => post.channel)).toEqual(['C0NOTIFY']);
    expect(f.calls.some(call => call.method === 'users.lookupByEmail')).toBe(false);
  });
  it('uses the delayed comment and its own mentions, then suppresses its replay', async () => {
    const f = fixture();
    addComment(f.db, 'first', '<p>Earlier note <span data-id="outsider">@Example outsider</span></p>',
      { createdAt: new Date(Date.now() - 1000).toISOString() });
    addComment(f.db, 'second', '<p>Later note</p>');
    const first = { ...commentEvent('first'), dmTargets: [{ email: 'outsider@example.com', reason: 'mention' }] };
    expect((await f.send(first)).body).toEqual({ success: true });
    expect((await f.send(commentEvent('second'))).body).toEqual({ success: true });
    expect((await f.send(first)).body).toEqual({ success: true, duplicate: true });
    const [channelFirst, dmFirst, channelSecond] = f.posts();
    expect(f.posts()).toHaveLength(3);
    expect(channelFirst.channel).toBe('C0NOTIFY');
    expect(dmFirst.channel).toBe('DUOUTSIDER');
    expect(f.text(channelFirst)).toContain('Earlier note');
    expect(f.text(dmFirst)).toContain('Earlier note');
    expect(f.text(channelSecond)).toContain('Later note');
  });
  it('claims a comment once across concurrent requests', async () => {
    const f = fixture();
    addComment(f.db, 'same', 'One note');
    const results = await Promise.all([f.send(commentEvent('same')), f.send(commentEvent('same'))]);
    expect(results.filter(result => result.body.duplicate === true)).toHaveLength(1);
    expect(f.posts()).toHaveLength(1);
    expect(f.db.prepare('SELECT workspace_id FROM qa_slack_receipts').all()).toEqual([{ workspace_id: 'one' }]);
  });
  it('refuses missing IDs and comments outside the actor, task or workspace scope', async () => {
    const f = fixture();
    addComment(f.db, 'own', 'Matching recent comment');
    addComment(f.db, 'other-author', 'Another author', { actor: 'reviewer' });
    addComment(f.db, 'other-workspace', 'Another workspace', { workspace: 'two' });
    f.db.exec("INSERT INTO tasks(id,workspace_id,task_key,project_id,title,status_id,priority,creator_id) VALUES('other-task','one','EX-2','project','Another task','todo','high','actor')");
    addComment(f.db, 'different-task', 'Different task', { task: 'other-task' });
    addComment(f.db, 'future', 'Future timestamp', { createdAt: new Date(Date.now() + 120000).toISOString() });
    for (const commentId of [undefined, 'missing', 'other-author', 'other-workspace', 'different-task', 'future']) {
      expect(await f.send({ ...commentEvent('own'), commentId })).toEqual({ status: 404, body: { error: 'comment_unavailable' } });
    }
    expect(f.posts()).toEqual([]);
    expect(f.db.prepare('SELECT id FROM qa_slack_receipts').all()).toEqual([]);
  });
  it('leaves the comment claim available until a destination is configured', async () => {
    const f = fixture();
    addComment(f.db, 'repair', 'After configuration');
    f.db.exec("UPDATE backup_settings SET task_notify_channel='unknown-channel'");
    expect((await f.send(commentEvent('repair'))).body).toEqual({ error: 'channel_not_found' });
    expect(f.db.prepare('SELECT id FROM qa_slack_receipts').all()).toEqual([]);
    f.db.exec("UPDATE backup_settings SET task_notify_channel='C0NOTIFY'");
    expect((await f.send(commentEvent('repair'))).body).toEqual({ success: true });
    expect(f.posts()).toHaveLength(1);
  });
  it.each(['rejected', 'unknown'] as const)('keeps the claim after a %s post outcome', async outcome => {
    const f = fixture();
    addComment(f.db, 'uncertain', 'One attempt');
    if (outcome === 'rejected') f.postResult.mockResolvedValueOnce(Response.json({ ok: false, error: 'not_in_channel' }));
    else f.postResult.mockRejectedValueOnce(new Error('connection closed after dispatch'));
    const result = await f.send(commentEvent('uncertain'));
    expect(result).toEqual({ status: 502, body: { error: outcome === 'rejected' ? 'comment_delivery_failed' : 'comment_delivery_unknown' } });
    expect((await f.send(commentEvent('uncertain'))).body).toEqual({ success: true, duplicate: true });
    expect(f.posts()).toHaveLength(1);
  });
  it('sends task digests only to the email-matched account, with escaped titles', async () => {
    const f = fixture();
    const hour = new Date(Date.now() + 8 * 60 * 60 * 1000).getUTCHours();
    f.db.prepare("INSERT INTO user_notification_preferences(workspace_id,user_id,enabled,frequency,hour) VALUES('one','assignee',1,'daily',?)").run(hour);
    f.db.prepare("INSERT INTO user_notification_preferences(workspace_id,user_id,enabled,frequency,hour) VALUES('one','outsider',1,'daily',?)").run(hour);
    f.db.exec(`UPDATE members SET email='renamed@example.com' WHERE id='outsider';
      INSERT INTO tasks(id,workspace_id,task_key,project_id,title,status_id,priority,creator_id,assignee_id)
        VALUES('task-2','one','EX-2','project','<!channel> urgent','todo','high','actor','outsider')`);
    await runSlackDigest(f.env, { waitUntil: () => {} } as never);
    const dms = f.posts();
    expect(dms.map(post => post.channel)).toEqual(['DUASSIGNEE']);
    expect(f.calls.some(call => call.method === 'users.list')).toBe(false);
    expect(f.text(dms[0])).toContain('Stored &amp;lt;!channel&amp;gt; title');
  });
  it('sends no task DM or digest to a member who unlinked Slack in My settings', async () => {
    const f = fixture();
    const hour = new Date(Date.now() + 8 * 60 * 60 * 1000).getUTCHours();
    f.db.exec(`INSERT INTO slack_link_preferences(workspace_id,member_id,linking_disabled,updated_at) VALUES('one','reviewer',1,'2026-10-04T00:00:00Z'),('one','assignee',0,'2026-10-04T00:00:00Z')`);
    await f.send({ type: 'assignee_changed', taskId: 'task', dmTargets: [{ email: 'assignee@example.com', reason: 'x' }, { email: 'reviewer@example.com', reason: 'x' }] });
    expect(f.posts().filter(post => String(post.channel).startsWith('D')).map(post => post.channel)).toEqual(['DUASSIGNEE']);
    f.calls.length = 0;
    f.db.exec("UPDATE slack_link_preferences SET linking_disabled=1 WHERE member_id='assignee'");
    f.db.prepare("INSERT INTO user_notification_preferences(workspace_id,user_id,enabled,frequency,hour) VALUES('one','assignee',1,'daily',?)").run(hour);
    await runSlackDigest(f.env, { waitUntil: () => {} } as never);
    expect(f.posts()).toEqual([]);
    expect(f.calls.some(call => call.method === 'users.lookupByEmail')).toBe(false);
  });
  it.each(['daily', 'weekly'])('excludes cancelled tasks from %s completion and open-work report counts', async reportType => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-28T04:00:00Z'));
    const f = fixture();
    f.db.exec(`INSERT INTO statuses(id,workspace_id,name,is_done,is_cancelled) VALUES
      ('done','one','Done',1,0),('cancelled','one','Cancelled Review',1,1);
      INSERT INTO tasks(id,workspace_id,task_key,project_id,title,status_id,priority,creator_id,assignee_id,due_date,completed_at) VALUES
      ('done-task','one','EX-2','project','Completed work','done','medium','actor','assignee','2026-10-27','2026-10-28T01:00:00Z'),
      ('cancelled-task','one','EX-3','project','Cancelled overdue work','cancelled','medium','actor','assignee','2026-10-27','2026-10-28T01:00:00Z'),
      ('cancelled-next','one','EX-4','project','Cancelled upcoming work','cancelled','medium','actor','assignee','2026-10-29','2026-10-28T01:00:00Z'),
      ('open-overdue','one','EX-5','project','Open overdue work','todo','medium','actor','assignee','2026-10-27',NULL),
      ('open-next','one','EX-6','project','Open upcoming work','todo','medium','actor','assignee','2026-10-29',NULL);`);
    f.db.prepare(`INSERT INTO user_report_configs(id,workspace_id,user_id,report_type,enabled,hour,weekday,template_key,custom_template,send_target,send_channel)
      VALUES('report','one','assignee',?,1,12,3,'custom',?,'channel','C0REPORT')`).run(reportType,
      'done={{completed_count}};open={{in_progress_count}};late={{overdue_count}}\n{{completed_tasks}}\n{{in_progress_tasks}}\n{{upcoming_deadlines}}');
    await runSlackDigest(f.env, { waitUntil: () => {} } as never);
    const posts = f.posts();
    expect(posts).toHaveLength(1);
    expect(posts[0].channel).toBe('C0REPORT');
    const body = f.text(posts[0]);
    expect(body).toContain('done=1;open=3;late=1');
    expect(body).toContain('Completed work');
    expect(body).toContain('Open overdue work');
    expect(body).toContain('Open upcoming work');
    expect(body).not.toContain('Cancelled');
  });
  it.each([
    ['2026-10-27T16:00:00Z', 0], ['2026-10-27T23:59:00Z', 7],
    ['2026-10-28T00:01:00Z', 8], ['2026-10-28T15:59:00Z', 23],
  ] as const)('uses the Taipei day throughout the report at %s', async (at, hour) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(at));
    const f = fixture();
    f.db.exec(`INSERT INTO tasks(id,workspace_id,task_key,project_id,title,status_id,priority,creator_id,assignee_id,due_date)
      VALUES('open-overdue','one','EX-5','project','Open work','todo','medium','actor','assignee','2026-10-27')`);
    f.db.prepare(`INSERT INTO user_report_configs(id,workspace_id,user_id,report_type,enabled,hour,weekday,template_key,custom_template,send_target,send_channel)
      VALUES('report','one','assignee','daily',1,?,3,'custom',?,'channel','C0REPORT')`).run(hour, '{{date}} late={{overdue_count}}');
    await runSlackDigest(f.env, { waitUntil: () => {} } as never);
    const posts = f.posts();
    expect(posts).toHaveLength(1);
    expect(f.text(posts[0])).toContain('2026-10-28 late=1');
  });
  it('does not remind reviewers about terminal review-labelled statuses', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-28T04:00:00Z'));
    const f = fixture();
    f.db.exec(`INSERT INTO statuses(id,workspace_id,name,is_done,is_cancelled) VALUES
      ('done-review','one','Review completed',1,0),('cancelled','one','Cancelled Review',1,1),('review','one','Review',0,0);
      UPDATE tasks SET status_id='review';
      INSERT INTO tasks(id,workspace_id,task_key,project_id,title,status_id,priority,creator_id,reviewer_id) VALUES
      ('closed-review','one','EX-2','project','Completed review work','done-review','medium','actor','assignee'),
      ('cancelled-review','one','EX-3','project','Cancelled review work','cancelled','medium','actor','assignee'),
      ('open-review','one','EX-4','project','Open review work','review','medium','actor','assignee');
      INSERT INTO user_notification_preferences(workspace_id,user_id,enabled,frequency,hour,include_assigned,include_review)
      VALUES('one','assignee',1,'daily',12,0,1);`);
    await runSlackDigest(f.env, { waitUntil: () => {} } as never);
    const posts = f.posts();
    expect(posts).toHaveLength(1);
    const body = f.text(posts[0]);
    expect(body).toContain('Open review work');
    expect(body).not.toContain('Completed review work');
    expect(body).not.toContain('Cancelled review work');
  });
  it('returns a generic error instead of internal details', async () => {
    const f = fixture();
    f.db.exec('DROP TABLE backup_settings');
    const result = await f.send({ type: 'report', channelTarget: 'reports', reportContent: 'Hello' });
    expect(result.status).toBe(500);
    expect(result.body).toEqual({ error: 'notify_failed' });
  });
});
