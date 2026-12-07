// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { deliverQaJob, qaNotificationMessage, qaRouteAllowed, type QaDeliveryState, type QaDeliveryStore } from '../../docker/volumes/functions/slack-deliver/qa-core';
import { type Job, type Row } from '../../docker/volumes/functions/slack-deliver/core';
import { type QaIssue } from '../lib/qa/domain';

const issue = { id: 'issue', workspaceId: 'default', projectId: 'project', title: 'Example <!channel>', reporterId: 'reporter',
  assigneeId: 'member', qaOwnerId: 'qa', state: 'triaged', priority: 2, severity: 'high', dueDate: '2026-10-10', fixCycle: 1,
  version: 2, targets: [], runs: [], taskIds: [] } as QaIssue;
const state: QaDeliveryState = { issue, project: { id: 'project', line_id: 'line', name: 'Example project', is_archived: false }, triagers: ['admin'],
  members: [{ id: 'member', name: 'Example member' }, { id: 'qa', name: 'Example QA' }, { id: 'reporter', name: 'Example reporter' }] };
const config = { enabled: true, teamId: 'TEXAMPLE', dmEnabled: true, routes: [{ lineId: 'line', channelId: 'CTASK' }], qaRoutes: [{ lineId: 'line', channelId: 'CBUG' }] };
const job: Job = { id: 1, task_id: 'qa:issue', team_id: 'TEXAMPLE', target_type: 'channel', target_id: 'CBUG', attempts: 1,
  payload: { recordType: 'qa', kind: 'qa', issueId: 'issue', eventType: 'triage', actorId: 'reporter', detail: '責任人：未指定 → Example member' } };
function setup() {
  let live: QaDeliveryState | undefined = structuredClone(state), liveConfig = structuredClone(config), allowed = true, user: string | undefined = 'UEXAMPLE';
  let thread: string | undefined, qa = true;
  const posts: Row[] = [], results: Row[] = [];
  const store: QaDeliveryStore = { enabled: async () => qa, config: async () => liveConfig, token: async () => 'example-token', binding: async () => user,
    state: async () => live, mentionStillValid: vi.fn(async () => false),
    finishWithEmailFallback: vi.fn(async (_job, _owner, _appBase, result) => { results.push(result); return true; }),
    canRead: vi.fn(async () => allowed), thread: async () => thread, workflow: async () => undefined, canSend: async () => true,
    finish: vi.fn(async (_job, _owner, result) => { results.push(result); return true; }) };
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/auth.test')) return Response.json({ ok: true, team_id: 'TEXAMPLE' });
    if (url.includes('/users.info')) return Response.json({ ok: true, user: { team_id: 'TEXAMPLE' } });
    if (url.includes('/conversations.open')) return Response.json({ ok: true, channel: { id: 'DEXAMPLE' } });
    if (url.includes('/conversations.members')) throw new Error('QA DM must use LIVO permissions');
    posts.push(JSON.parse(String(init?.body))); return Response.json({ ok: true, ts: '1791158400.000001' });
  }) as unknown as typeof fetch;
  return { store, fetcher, posts, results, deny: () => { allowed = false; }, unbind: () => { user = undefined; },
    remove: () => { live = undefined; }, reassign: () => { live!.issue.assigneeId = 'other'; }, reroute: () => { liveConfig.qaRoutes = []; },
    root: (value: string) => { thread = value; }, disableQa: () => { qa = false; },
    disableDm: () => { liveConfig.dmEnabled = false; } };
}
const personal: Job = { ...job, target_type: 'member', target_id: 'member' };
const mention: Job = { ...personal, target_id: 'mentioned', payload: { ...personal.payload,
  eventType: 'mention', commentId: 'comment', notificationId: 'notice', detail: 'Example <!channel>' } };
describe('QA notification channel routing and personal permissions', () => {
  it('uses only QA routes and preserves source-channel echo prevention', () => {
    expect(qaRouteAllowed(config, state, job)).toBe(true);
    expect(qaRouteAllowed(config, state, { ...job, target_id: 'CTASK' })).toBe(false);
    expect(qaRouteAllowed({ ...config, qaRoutes: undefined }, state, job)).toBe(false);
    expect(qaRouteAllowed(config, state, { ...job, payload: { ...job.payload, sourceChannelId: 'CBUG' } })).toBe(false);
  });
  it('posts a Bug card and JJ-style project, people, priority and deadline fields', async () => {
    const t = setup(); expect(await deliverQaJob(job, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('sent');
    expect(t.posts[0]).toMatchObject({ channel: 'CBUG', unfurl_links: false, unfurl_media: false });
    expect(t.posts[0].text).toContain('Example project'); expect(t.posts[0].text).toContain('優先級：高'); expect(t.posts[0].text).not.toContain('P2'); expect(t.posts[0].text).toContain('2026-10-10');
    expect(t.posts[0].text).toContain('Example member'); expect(t.posts[0].text).toContain('&lt;!channel&gt;');
    expect(t.posts[0].blocks.some((b: Row) => b.elements?.some((e: Row) => e.action_id === 'livo_qa_comment'))).toBe(true);
  });
  it('loads the trusted queued actor label on both reads before delivery', async () => {
    const t = setup();
    t.store.state = vi.fn(async () => state);
    expect(await deliverQaJob(job, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('sent');
    expect(t.store.state).toHaveBeenCalledTimes(2);
    expect(t.store.state).toHaveBeenNthCalledWith(1, issue.id, job.payload.eventType, job.payload.detail, job.payload.actorId);
    expect(t.store.state).toHaveBeenNthCalledWith(2, issue.id, job.payload.eventType, job.payload.detail, job.payload.actorId);
  });
  it('delivers responsible-member DMs without channel membership or channel routes', async () => {
    const t = setup(); t.reroute(); expect(await deliverQaJob(personal, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('sent');
    expect(t.posts[0].channel).toBe('DEXAMPLE'); expect(t.posts[0]).not.toHaveProperty('thread_ts'); expect(t.store.canRead).toHaveBeenCalledTimes(2);
  });
  it.each(['disableDm', 'disableQa'] as const)('honors %s immediately before posting', async disable => {
    const t = setup();
    t.store.canSend = async () => {
      t[disable]();
      return true;
    };
    expect(await deliverQaJob(personal, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('skipped');
    expect(t.posts).toHaveLength(0);
  });
  it('privately notifies an eligible mentioned reader without requiring assignment or a QA channel route', async () => {
    const t = setup();
    t.reroute();
    t.store.mentionStillValid = vi.fn(async () => true);
    expect(await deliverQaJob(mention, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('sent');
    expect(t.store.mentionStillValid).toHaveBeenCalledTimes(2);
    expect(t.store.mentionStillValid).toHaveBeenCalledWith(mention);
    expect(t.store.canRead).toHaveBeenCalledWith('mentioned', 'TEXAMPLE', 'issue');
    expect(t.posts[0]).toMatchObject({ channel: 'DEXAMPLE', unfurl_links: false, unfurl_media: false });
    expect(t.posts[0].text).toContain('有人在 Bug 留言提及你');
    expect(t.posts[0].text).toContain('Example &lt;!channel&gt;');
    expect(qaRouteAllowed(config, state, { ...job, payload: mention.payload })).toBe(false);
  });
  it.each(['evidence', 'binding', 'permission', 'setting', 'self'] as const)('stops a mention DM when %s is ineligible', async reason => {
    const t = setup();
    let valid = true;
    t.store.mentionStillValid = vi.fn(async () => valid);
    t.store.canSend = async () => {
      if (reason === 'evidence') valid = false;
      if (reason === 'binding') t.unbind();
      if (reason === 'permission') t.deny();
      if (reason === 'setting') t.disableDm();
      return true;
    };
    const candidate = reason === 'self' ? { ...mention, target_id: 'reporter' } : mention;
    expect(await deliverQaJob(candidate, 'owner', t.store, 'https://example.com', t.fetcher)).not.toBe('sent');
    expect(t.posts).toHaveLength(0);
  });
  it('delivers a newly reported Bug to its project coordinator before responsibility is assigned', async () => {
    const t = setup(); t.reroute();
    t.store.state = async () => ({ ...state, issue: { ...issue, state: 'new', assigneeId: null, qaOwnerId: null }, triagers: ['member'] });
    expect(await deliverQaJob({ ...personal, payload: { ...personal.payload, eventType: 'created' } },
      'owner', t.store, 'https://example.com', t.fetcher)).toBe('sent');
    expect(t.posts).toHaveLength(1); expect(t.posts[0].channel).toBe('DEXAMPLE'); expect(t.store.canRead).toHaveBeenCalledTimes(2);
  });
  it.each(['member', 'qa'] as const)('notifies an assigned %s about a newly created Bug through verified personal delivery', async target => {
    const t = setup(); t.reroute();
    t.store.state = async () => ({ ...state, issue: { ...issue, state: 'new' }, triagers: ['admin'] });
    const created = { ...personal, target_id: target, payload: { ...personal.payload, eventType: 'created' } };
    expect(await deliverQaJob(created, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('sent');
    expect(t.posts).toHaveLength(1); expect(t.posts[0].channel).toBe('DEXAMPLE'); expect(t.store.canRead).toHaveBeenCalledTimes(2);
  });
  it('still notifies the assigned team after triage and skips the triage audience', async () => {
    const t = setup();
    const payload = { ...personal.payload, eventType: 'created' };
    expect(await deliverQaJob({ ...personal, payload }, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('sent');
    expect(await deliverQaJob({ ...personal, target_id: 'admin', payload }, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('skipped');
    expect(t.posts).toHaveLength(1);
  });
  it.each(['member', 'qa'] as const)('rechecks the created Bug recipient %s after permission, binding or assignment changes', async target => {
    for (const reason of ['permission', 'binding', 'assignment'] as const) {
      const t = setup();
      const live = { ...state, issue: { ...issue, state: 'new' as const }, triagers: ['admin'] };
      t.store.state = async () => live;
      t.store.canSend = async () => {
        if (reason === 'permission') t.deny();
        if (reason === 'binding') t.unbind();
        if (reason === 'assignment') { if (target === 'member') live.issue.assigneeId = 'other'; else live.issue.qaOwnerId = 'other'; }
        return true;
      };
      const created = { ...personal, target_id: target, payload: { ...personal.payload, eventType: 'created' } };
      expect(await deliverQaJob(created, 'owner', t.store, 'https://example.com', t.fetcher)).not.toBe('sent');
      expect(t.posts).toHaveLength(0);
    }
  });
  it('does not send the reporter a self-notice when the default QA owner is the actor', async () => {
    const t = setup();
    t.store.state = async () => ({ ...state, issue: { ...issue, state: 'new', qaOwnerId: 'reporter' }, triagers: ['admin'] });
    const created = { ...personal, target_id: 'reporter', payload: { ...personal.payload, eventType: 'created', actorId: 'reporter' } };
    expect(await deliverQaJob(created, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('skipped');
    expect(t.posts).toHaveLength(0); expect(t.store.canRead).not.toHaveBeenCalled();
  });
  it.each(['permission', 'binding', 'responsibility', 'deleted', 'route'] as const)('does not leak a queued notice after %s changes', async reason => {
    const t = setup();
    t.store.canSend = async () => { if (reason === 'permission') t.deny(); if (reason === 'binding') t.unbind();
      if (reason === 'responsibility') t.reassign(); if (reason === 'deleted') t.remove(); if (reason === 'route') t.reroute(); return true; };
    expect(await deliverQaJob(reason === 'route' ? job : personal, 'owner', t.store, 'https://example.com', t.fetcher)).not.toBe('sent');
    expect(t.posts).toHaveLength(0);
  });
  it('rejects unverified recipients before opening a DM', async () => {
    const t = setup(); t.unbind(); expect(await deliverQaJob(personal, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('failed'); expect(t.posts).toHaveLength(0);
  });
  it('rechecks the responsible role, workflow state and current project before posting a handoff', async () => {
    const t = setup();
    const handoff = { ...personal, target_id: 'qa', payload: { ...personal.payload, eventType: 'set_state',
      state: 'verification', responsibilityRules: [{ role: 'qaOwnerId', reason: 'state' }] } };
    t.store.state = async () => ({ ...state, issue: { ...issue, state: 'verification' } });
    expect(await deliverQaJob(handoff, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('sent');
    t.reroute();
    expect(await deliverQaJob({ ...handoff, target_id: 'member' }, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('skipped');
    t.store.state = async () => state;
    expect(await deliverQaJob(handoff, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('skipped');
    expect(t.posts).toHaveLength(1);
  });
  it('names the current deployed environment and build until the required target passes', async () => {
    const t = setup();
    const target = { id: 'target-example', environment: 'Stage', component: '', build: '1.2.3', required: true,
      deployedAt: '2026-10-10T00:00:00Z', deployedBy: 'member', deploymentEvidence: '' };
    const live: QaIssue = { ...issue, state: 'verification', targets: [target] };
    t.store.state = async () => ({ ...state, issue: live });
    const deployment = { ...personal, target_id: 'qa', payload: { ...personal.payload, eventType: 'record_deployment',
      fixCycle: 1, deployedTargetIds: [target.id], responsibilityRules: [{ role: 'qaOwnerId', reason: 'deployment' }] } };
    expect(await deliverQaJob(deployment, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('sent');
    expect(t.posts[0].text).toContain('必要環境已部署，請驗證');
    expect(t.posts[0].text).toContain('環境：Stage｜版本：1.2.3');
    live.runs = [{ id: 'run-example', targetId: target.id, fixCycle: 1, sequence: 1, environment: 'Stage', component: '',
      build: '1.2.3', testerId: 'qa', result: 'pass', note: '', createdAt: '2026-10-10T00:01:00Z' }];
    expect(await deliverQaJob(deployment, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('skipped');
    live.runs = []; live.fixCycle = 2;
    expect(await deliverQaJob(deployment, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('skipped');
    expect(t.posts).toHaveLength(1);
  });
  it('checks binding identity after the last QA record-access read', async () => {
    const t = setup(); let reads = 0;
    t.store.canRead = async () => { if (++reads === 2) t.unbind(); return true; };
    expect(await deliverQaJob(personal, 'owner', t.store, 'https://example.com', t.fetcher)).toBe('failed'); expect(t.posts).toHaveLength(0);
  });
  it('threads updates only within a fixed hour from the root receipt', async () => {
    const now = Date.parse('2026-10-05T09:00:00Z'), t = setup(); t.root(`${now / 1000 - 60}.000001`);
    await deliverQaJob(job, 'owner', t.store, 'https://example.com', t.fetcher, now);
    expect(t.posts[0]).toHaveProperty('thread_ts'); t.root(`${now / 1000 - 3600}.000000`);
    await deliverQaJob(job, 'owner', t.store, 'https://example.com', t.fetcher, now);
    expect(t.posts[1]).not.toHaveProperty('thread_ts');
  });
  it('keeps a post with an unknown transport result for review instead of resending', async () => {
    const t = setup(), base = t.fetcher;
    const fetcher = (async (...args: Parameters<typeof fetch>) => { if (String(args[0]).includes('/chat.postMessage')) throw new Error('network lost'); return base(...args); }) as typeof fetch;
    expect(await deliverQaJob(job, 'owner', t.store, 'https://example.com', fetcher)).toBe('review');
  });
  it.each(['no_slack_binding', 'slack_disabled', 'definitive_rejection'])(
    'queues Email once for a verified fresh responsibility with %s', async reason => {
      const t = setup();
      let fetcher = t.fetcher;
      if (reason === 'no_slack_binding') t.unbind();
      if (reason === 'slack_disabled') t.disableDm();
      if (reason === 'definitive_rejection') fetcher = (async (...args: Parameters<typeof fetch>) =>
        String(args[0]).includes('/chat.postMessage')
          ? Response.json({ ok: false, error: 'channel_not_found' }, { status: 404 })
          : t.fetcher(...args)) as typeof fetch;
      await deliverQaJob(personal, 'owner', t.store, 'https://example.com', fetcher);
      expect(t.store.finishWithEmailFallback).toHaveBeenCalledTimes(1);
      expect(t.store.finish).not.toHaveBeenCalled();
      expect(t.posts).toHaveLength(0);
    });
  it.each(['denied', 'uncertain', 'stale'])('keeps Email closed on %s delivery', async reason => {
    const t = setup();
    let fetcher = t.fetcher;
    if (reason === 'denied') t.deny();
    if (reason === 'stale') t.reassign();
    if (reason === 'uncertain') fetcher = (async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).includes('/chat.postMessage')) throw new Error('lost Slack response');
      return t.fetcher(...args);
    }) as typeof fetch;
    await deliverQaJob(personal, 'owner', t.store, 'https://example.com', fetcher);
    expect(t.store.finishWithEmailFallback).not.toHaveBeenCalled();
    expect(t.store.finish).toHaveBeenCalledTimes(1);
  });
  it('requires a durable receipt and retains an uncertain sending lease on database failure', async () => {
    const t = setup(); t.store.finish = async () => { throw new Error('database unavailable'); };
    await expect(deliverQaJob(job, 'owner', t.store, 'https://example.com', t.fetcher)).rejects.toThrow('database unavailable');
    expect(t.posts).toHaveLength(1);
  });
  it('formats comments as escaped, bounded text', () => {
    const msg = qaNotificationMessage(state, { ...job, payload: { ...job.payload, eventType: 'comment', detail: '<p>Hello &amp; world</p>'.repeat(1000) } }, 'https://example.com');
    expect(msg.blocks.length).toBeLessThanOrEqual(50);
    expect(msg.blocks.filter((b: Row) => b.type === 'section').every((b: Row) => b.text.text.length <= 3000)).toBe(true);
  });
});
