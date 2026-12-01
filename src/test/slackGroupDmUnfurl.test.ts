import { describe, expect, it, vi } from 'vitest';
import { createGroupDmUnfurlActions, handleTaskUnfurl } from '@/lib/slackTaskUnfurl';

const team = 'TEXAMPLE';
const channelId = 'CEXAMPLE';
const taskUrl = 'https://app.example.com/?task=EX-12';
const qaUrl = 'https://app.example.com/?qa=example-bug';
const title = 'A <private> & visible title | example';
const users = ['USENDER', 'UREADER', 'UOTHER'];
const bot = { ok: true, team_id: team, bot_id: 'BEXAMPLE', user_id: 'UINSTALLED' };
const groupChannel = {
  id: channelId, is_mpim: true, is_private: true, is_channel: true, is_im: false,
  context_team_id: team, is_archived: false, is_shared: false, is_ext_shared: false, is_pending_ext_shared: false,
};

function fixture() {
  const payload = { type: 'event_callback', team_id: team, event: {
    type: 'link_shared', source: 'conversations_history', channel: channelId, user: users[0],
    message_ts: '1234567890.123456', links: [{ url: taskUrl }, { url: qaUrl }],
  } };
  const memberIds = [...users];
  const group = { ...groupChannel };
  const config = { enabled: true, teamId: team, previewMode: 'project_routes' };
  const slack = vi.fn(async (method: string, _body: Record<string, unknown>): Promise<Record<string, unknown>> =>
    method === 'auth.test' ? bot : { ok: true });
  const groupSlack = vi.fn(async (method: string, _body: Record<string, unknown>) => {
    if (method === 'auth.test') return { ok: true, team_id: team, user_id: users[1] };
    if (method === 'conversations.info') return { ok: true, channel: group };
    return { ok: true, members: [...memberIds] };
  });
  const groupActor = vi.fn(async (p: Record<string, unknown>) => {
    const user = String(p.user_id);
    return { id: 'member-' + user, team, slack_user: user };
  });
  const project = { id: 'example-project', name: 'Outside preview', is_archived: false };
  const task = { id: 'example-task', task_key: 'EX-12', title, project_id: project.id, status_id: 'example-status' };
  const bug = { id: 'example-bug', title, projectId: project.id };
  const actions = {
    appUrl: 'https://app.example.com/', config: vi.fn(async () => config), slack,
    actor: vi.fn(async (): Promise<Record<string, unknown> | undefined> => undefined),
    card: vi.fn(async (_actor: Record<string, unknown>, _reference: string) =>
      ({ task, project, status: { id: task.status_id, name: 'Outside preview' } })),
    qaCard: vi.fn(async (_actor: Record<string, unknown>, _reference: string) =>
      ({ issue: bug, project, stateLabel: 'Outside preview', assigneeName: 'Outside preview' })),
    groupDm: vi.fn((requested: string) => createGroupDmUnfurlActions(requested, groupActor, groupSlack)),
  };
  const writes = () => slack.mock.calls.filter(([method]) => method === 'chat.unfurl');
  return { actions, payload, group, groupSlack, groupActor, memberIds, config, task, writes };
}

describe('title-only group direct message previews', () => {
  it('checks every recipient and emits only the escaped linked title for Task and Bug', async () => {
    const f = fixture();
    f.memberIds.push(bot.user_id);
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.actions.actor).not.toHaveBeenCalled();
    expect(f.groupActor.mock.calls.map(([input]) => input.user_id).sort()).toEqual([...users].sort());
    expect(f.actions.card.mock.calls.map(([actor, id]) => [actor.slack_user, id])).toEqual([
      ['USENDER', 'EX-12'], ['UOTHER', 'example-task'], ['UREADER', 'example-task'],
    ]);
    expect(f.actions.qaCard).toHaveBeenCalledTimes(3);
    const safe = 'A &lt;private&gt; &amp; visible title ｜ example';
    expect(f.writes()).toEqual([['chat.unfurl', { channel: channelId, ts: f.payload.event.message_ts, unfurls:
      Object.fromEntries([taskUrl, qaUrl].map(url => [url, {
        fallback: safe,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', verbatim: true, text: '<' + url + '|' + safe + '>' } }],
      }])),
    }]]);
  });

  it('uses only the event group for two eligible conversations without a channel list', async () => {
    const f = fixture();
    const second = 'GSECOND';
    const currentSlack = f.groupSlack.getMockImplementation()!;
    f.groupSlack.mockImplementation(async (method, body) => method === 'conversations.info'
      ? { ok: true, channel: { ...f.group, id: String(body.channel) } }
      : currentSlack(method, body));

    for (const id of [channelId, second]) {
      f.payload.event.channel = id;
      f.groupSlack.mockClear();
      await handleTaskUnfurl(f.payload, f.actions);
      expect(f.groupSlack.mock.calls.filter(([method]) => method !== 'auth.test').map(([, body]) => body.channel))
        .toEqual([id, id, id, id]);
    }
    expect(f.writes().map(([, body]) => body.channel)).toEqual([channelId, second]);
    expect(f.writes().every(([, body]) => Object.keys(body.unfurls as object).length === 2)).toBe(true);
  });

  it('keeps the ordinary channel preview on its regular path when group previews are available', async () => {
    const f = fixture();
    f.config.previewMode = 'internal_channels';
    f.actions.slack.mockResolvedValue({ ok: true, channel: { ...f.group, is_mpim: false, is_member: true } });
    f.actions.actor.mockResolvedValue({ id: 'example-member', team, slack_user: users[0] });
    const queue = vi.fn();
    await handleTaskUnfurl(f.payload, f.actions, queue);
    expect(f.groupSlack).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
    expect(f.writes()).toHaveLength(1);
    expect(f.writes()[0][1].unfurls).toMatchObject({
      [taskUrl]: { fallback: expect.stringContaining('Outside preview') },
    });
  });

  it('queues group verification when the bot cannot read a possible MPIM', async () => {
    const f = fixture();
    f.config.previewMode = 'internal_channels';
    f.actions.slack.mockRejectedValueOnce(Object.assign(new Error('Channel unavailable'), { slackError: 'channel_not_found' }));
    const queued: Promise<unknown>[] = [];
    await expect(handleTaskUnfurl(f.payload, f.actions, work => { queued.push(work); })).resolves.toEqual({});
    expect(queued).toHaveLength(1);
    await Promise.all(queued);
    expect(f.actions.actor).not.toHaveBeenCalled();
    expect(f.writes()).toHaveLength(1);
  });

  it('lets transient bot lookup failures reach the ordinary channel retry path', async () => {
    const f = fixture();
    f.config.previewMode = 'internal_channels';
    f.actions.slack.mockRejectedValueOnce(Object.assign(new Error('Slack unavailable'), { slackError: 'timeout' }));
    const queue = vi.fn();
    await expect(handleTaskUnfurl(f.payload, f.actions, queue)).rejects.toThrow('Slack unavailable');
    expect(f.groupSlack).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
  });

  it('accepts the other MPIM form when optional Slack Connect flags are omitted', async () => {
    const f = fixture();
    Object.assign(f.group, { is_channel: false, is_ext_shared: undefined, is_pending_ext_shared: undefined });
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.writes()).toHaveLength(1);
  });

  it('rechecks that the workspace group reader is still available before publishing', async () => {
    const f = fixture();
    const group = f.actions.groupDm(channelId);
    f.actions.groupDm.mockReturnValueOnce(group).mockReturnValueOnce(undefined);
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.actions.card).toHaveBeenCalled();
    expect(f.writes()).toEqual([]);
  });

  it('requires the exact conversation and rejects the Slack composer event', async () => {
    const f = fixture();
    f.payload.event.channel = 'COTHER';
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.groupSlack).toHaveBeenCalledWith('conversations.info', { channel: 'COTHER', include_num_members: true });
    expect(f.groupSlack.mock.calls.some(([method]) => method === 'conversations.members')).toBe(false);
    f.groupSlack.mockClear();
    f.payload.event.channel = channelId;
    f.payload.event.source = 'composer';
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.groupSlack).not.toHaveBeenCalled();
    expect(f.writes()).toEqual([]);
  });

  it.each([
    { is_mpim: false }, { is_private: false }, { is_im: true }, { is_channel: 'true' },
    { context_team_id: 'TOTHER' }, { context_team_id: undefined }, { is_shared: true },
    { is_shared: undefined }, { is_archived: true }, { is_ext_shared: true },
    { is_pending_ext_shared: true }, { is_pending_ext_shared: null }, { is_org_shared: 'false' },
    { internal_team_ids: ['TOTHER'] }, { shared_team_ids: null }, { connected_team_ids: ['TOTHER'] },
  ])('requires verified internal group metadata %j', async patch => {
    const f = fixture();
    Object.assign(f.group, patch);
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.groupActor).not.toHaveBeenCalled();
    expect(f.writes()).toEqual([]);
  });

  it.each([
    ['sender absent', ['UREADER', 'UOTHER', 'UEXTRA']],
    ['reader absent', ['USENDER', 'UOTHER', 'UEXTRA']],
    ['duplicate', ['USENDER', 'UREADER', 'UREADER']],
    ['oversized', ['USENDER', 'UREADER', ...Array.from({ length: 8 }, (_, i) => 'UEXTRA' + i)]],
  ] as const)('rejects an unverifiable roster when %s', async (_case, members) => {
    const f = fixture();
    f.memberIds.splice(0, f.memberIds.length, ...members);
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.groupActor).not.toHaveBeenCalled();
    expect(f.writes()).toEqual([]);
  });

  it('paginates the full roster and refuses membership change before publication', async () => {
    const f = fixture();
    const initial = f.groupSlack.getMockImplementation()!;
    let reads = 0;
    f.groupSlack.mockImplementation(async (method, body) => {
      if (method !== 'conversations.members') return initial(method, body);
      if (!body.cursor) return { ok: true, members: users.slice(0, 2), response_metadata: { next_cursor: 'page-two' } };
      return { ok: true, members: [reads++ === 0 ? users[2] : 'UNEW'], response_metadata: { next_cursor: '' } };
    });
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.groupActor).toHaveBeenCalledTimes(3);
    expect(reads).toBe(2);
    expect(f.writes()).toEqual([]);
  });

  it('does not publish when an audience identity cannot be verified', async () => {
    const f = fixture();
    f.groupActor.mockResolvedValueOnce({ id: '', team, slack_user: 'UOTHER' });
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.actions.card).not.toHaveBeenCalled();
    expect(f.writes()).toEqual([]);
  });

  it.each(['different-id', 'different-title'] as const)('skips a card when a recipient reads a %s', async difference => {
    const f = fixture();
    const original = f.actions.card.getMockImplementation()!;
    f.actions.card.mockImplementation(async (actor, id) => {
      const card = await original(actor, id);
      return actor.slack_user === 'UOTHER'
        ? { ...card, task: { ...card.task, ...(difference === 'different-id' ? { id: 'another-task' } : { title: 'Changed title' }) } }
        : card;
    });
    await handleTaskUnfurl(f.payload, f.actions);
    expect(Object.keys(f.writes()[0][1].unfurls as object)).toEqual([qaUrl]);
  });

  it('checks the delivery setting again after all reads', async () => {
    const f = fixture();
    f.actions.config.mockResolvedValueOnce(f.config).mockResolvedValueOnce({ ...f.config, enabled: false });
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.actions.config).toHaveBeenCalledTimes(2);
    expect(f.writes()).toEqual([]);
  });
});
