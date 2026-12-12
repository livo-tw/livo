// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { confirmSharedTitles, createTitleConsent, handleTaskUnfurl, type TaskUnfurlActions } from '../lib/slackTaskUnfurl';
import { handleInteraction, type Actions } from '../../docker/volumes/functions/slack-interact/handler';

type Row = Record<string, any>;
const appUrl = 'https://app.example.com';
const taskUrl = appUrl + '/?task=EX-12';
const qaId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const qaUrl = appUrl + '/?qa=' + qaId;
const project = { id: 'project-example', line_id: 'line-example', is_archived: false, name: 'Example' };
function fixture() {
  const channel = { id: 'CEXAMPLE', context_team_id: 'TEXAMPLE', is_channel: true, is_group: false,
    is_im: false, is_mpim: false, is_member: true, is_archived: false, is_shared: false,
    is_ext_shared: false, is_pending_ext_shared: false, shared_team_ids: ['TEXAMPLE'], pending_shared: [] as string[] };
  const config: Row = { enabled: true, teamId: 'TEXAMPLE', previewMode: 'internal_channels', routes: [], qaRoutes: [] };
  const payload = { type: 'event_callback', team_id: 'TEXAMPLE', event: { type: 'link_shared',
    source: 'conversations_history', channel: 'CEXAMPLE', user: 'UEXAMPLE', message_ts: '1234567890.123456', links: [{ url: taskUrl }, { url: qaUrl }] } };
  const slack = vi.fn(async (method: string, _body?: Row): Promise<Row> => method === 'conversations.info' ? { channel } : { ok: true });
  const actions = {
    appUrl, config: vi.fn(async () => config), slack,
    actor: vi.fn(async () => ({ id: 'member-example', team: 'TEXAMPLE', slack_user: 'UEXAMPLE' })),
    card: vi.fn(async () => ({ task: { id: 'task-example', task_key: 'EX-12', title: 'Safe <title> | <!channel>', project_id: project.id, status_id: 'status-example' }, project, status: { id: 'status-example', name: 'Ready' } })),
    qaCard: vi.fn(async () => ({ issue: { id: qaId, title: 'Example Bug', projectId: project.id }, project, stateLabel: 'New' })),
  } satisfies TaskUnfurlActions;
  const unfurls = () => slack.mock.calls.filter(([method]) => method === 'chat.unfurl').map(([, body]) => body!.unfurls);
  return { channel, config, payload, actions, slack, unfurls };
}

function consentFixture(channel = 'DPRIVATE') {
  const f = fixture();
  f.payload.event.channel = channel;
  const verified = vi.fn(async () => ({ id: 'member-example', team: 'TEXAMPLE', slack_user: 'UEXAMPLE' }));
  const actions: TaskUnfurlActions = {
    ...f.actions,
    titleConsent: createTitleConsent('test-signing-key-for-example-workspace', 'example', verified),
  };
  const prompts = () => f.slack.mock.calls.filter(([, body]) => body?.user_auth_blocks).map(([, body]) => body!);
  const click = () => ({
    type: 'block_actions', team: { id: f.payload.team_id }, user: { id: f.payload.event.user },
    channel: { id: channel }, actions: [prompts()[0].user_auth_blocks.at(-1).elements[0]],
  });
  const published = () => f.unfurls().filter(Boolean);
  return { ...f, actions, verified, prompts, click, published };
}

describe('consent for links pasted from the address bar', () => {
  it.each(['DPRIVATE', 'CPRIVATE', 'GPRIVATE'])('asks only the poster before attaching titles in %s', async channel => {
    const f = consentFixture(channel);
    if (!channel.startsWith('D')) f.slack.mockRejectedValueOnce(Object.assign(new Error(), { slackError: 'channel_not_found' }));
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.prompts()).toHaveLength(1);
    expect(f.prompts()[0]).not.toHaveProperty('unfurls');
    expect(f.published()).toEqual([]);
    expect(f.actions.actor).not.toHaveBeenCalled();
    expect(f.verified).toHaveBeenCalledWith({ user_id: 'UEXAMPLE', team_id: 'TEXAMPLE' });
    const pending: Promise<unknown>[] = [];
    const adapter = { taskUnfurl: f.actions, background: (work: Promise<unknown>) => { pending.push(work); } } as Actions;
    await handleInteraction(f.click(), 'example-envelope', adapter);
    await Promise.all(pending);
    expect(f.published()).toHaveLength(1);
    expect(f.slack.mock.calls.at(-1)).toEqual(['chat.unfurl', {
      channel, ts: f.payload.event.message_ts, unfurls: {
        [taskUrl]: { fallback: 'Safe &lt;title&gt; ｜ &lt;!channel&gt;', blocks: [expect.objectContaining({ type: 'section' })] },
        [qaUrl]: { fallback: 'Example Bug', blocks: [expect.objectContaining({ type: 'section' })] },
      },
    }]);
    const result = JSON.stringify(f.published());
    expect(result).toContain('<' + qaUrl + '|Example Bug>');
    expect(result).not.toMatch(/Ready|Example project|<!channel>|user_auth_blocks|actions|fields/);
  });

  it('keeps a private channel eligible for a prompt after both channel and group lookups report no access', async () => {
    const f = consentFixture('CUNKNOWN');
    const missing = Object.assign(new Error(), { slackError: 'channel_not_found' });
    f.slack.mockRejectedValueOnce(missing).mockResolvedValueOnce({ ok: true, team_id: 'TEXAMPLE', user_id: 'UBOT', bot_id: 'BBOT' });
    f.actions.groupDm = channelId => ({
      channelId, actor: vi.fn(), slack: vi.fn().mockResolvedValueOnce({ ok: true, team_id: 'TEXAMPLE', user_id: 'UREADER' })
        .mockRejectedValueOnce(missing),
    });
    const pending: Promise<unknown>[] = [];
    await handleTaskUnfurl(f.payload, f.actions, work => pending.push(work));
    await Promise.all(pending);
    expect(f.prompts()).toHaveLength(1);
    expect(f.published()).toEqual([]);
  });

  it('offers only a private prompt when Slack cannot confirm the channel audience', async () => {
    const f = consentFixture('CEXAMPLE');
    f.channel.is_shared = true;
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.prompts()).toHaveLength(1);
    expect(f.published()).toEqual([]);
  });

  it('preserves exact links with a long app path and a mix of IDs and card keys', async () => {
    const f = consentFixture();
    const base = appUrl + '/' + 'a'.repeat(1800);
    f.actions.appUrl = base + '/';
    const urls = [base + '/?task=task-example', base + '/?task=EX-12', base + '/?qa=' + qaId];
    f.payload.event.links = urls.map(url => ({ url }));
    await handleTaskUnfurl(f.payload, f.actions);
    const click = f.click();
    expect(click.actions[0].value.length).toBeLessThanOrEqual(2000);
    await confirmSharedTitles(click, f.actions);
    expect(Object.keys(f.published()[0])).toEqual(urls);
  });

  it('never posts when the original sender, workspace, channel, message or button data changes', async () => {
    const f = consentFixture();
    await handleTaskUnfurl(f.payload, f.actions);
    const click = f.click(), button = click.actions[0];
    const data = JSON.parse(button.value);
    for (const change of [{ ts: '2222.3333' }, { expires: Date.now() - 1 }, { urls: [taskUrl] },
      { urls: [appUrl + '/?task=EX-12&qa=private'] }, { proof: 'f'.repeat(64) }]) {
      const edited = { ...button, value: JSON.stringify({ ...data, ...change }) };
      await confirmSharedTitles({ ...click, actions: [edited] }, f.actions);
    }
    for (const change of [{ user: { id: 'UOTHER' } }, { team: { id: 'TOTHER' } }, { channel: { id: 'DOTHER' } }]) {
      await confirmSharedTitles({ ...click, ...change }, f.actions);
    }
    expect(f.published()).toEqual([]);
  });

  it('rejects a changed title, lost access, changed member or disabled policy at confirmation time', async () => {
    const f = consentFixture();
    await handleTaskUnfurl(f.payload, f.actions);
    const click = f.click();
    const task = await f.actions.card({}, 'EX-12');
    vi.mocked(f.actions.card).mockResolvedValueOnce({ ...task!, task: { ...task!.task, title: 'Renamed' } });
    await confirmSharedTitles(click, f.actions);
    vi.mocked(f.actions.qaCard!).mockResolvedValueOnce(undefined);
    await confirmSharedTitles(click, f.actions);
    f.verified.mockResolvedValueOnce({ id: 'replacement', team: 'TEXAMPLE', slack_user: 'UEXAMPLE' });
    await confirmSharedTitles(click, f.actions);
    f.config.previewMode = 'project_routes';
    await confirmSharedTitles(click, f.actions);
    expect(f.published()).toEqual([]);
  });

  it('skips composer, foreign teams, malformed messages and users without an authorized identity', async () => {
    const f = consentFixture();
    for (const change of [{ source: 'composer' }, { channel: 'COMPOSER' }, { channel: 'D' },
      { user_team: 'TOTHER' }, { message_ts: 'bad' }, { links: [{ url: 'https://other.example.com/?task=EX-12' }] }]) {
      await handleTaskUnfurl({ ...f.payload, event: { ...f.payload.event, ...change } }, f.actions);
    }
    expect(f.verified).not.toHaveBeenCalled();
    f.verified.mockResolvedValueOnce(undefined as never);
    await handleTaskUnfurl(f.payload, f.actions);
    expect(f.slack).not.toHaveBeenCalled();
    expect(f.actions.card).not.toHaveBeenCalled();
  });
});

describe('explicit manual card sharing in internal Slack channels', () => {
  it('previews readable Task and Bug links without adding automatic notification routes', async () => {
    const f = fixture(); await handleTaskUnfurl(f.payload, f.actions);
    expect(Object.keys(f.unfurls()[0])).toEqual([taskUrl, qaUrl]);
    expect(f.config.routes).toEqual([]); expect(f.config.qaRoutes).toEqual([]);
    expect(f.slack.mock.calls.map(([method]) => method)).toEqual(['conversations.info', 'conversations.info', 'chat.unfurl']);
    const title = f.unfurls()[0][taskUrl].blocks.find((block: Row) => block.type === 'section' && block.text).text.text;
    expect(title).toBe('*<' + taskUrl + '|Safe &lt;title&gt; ｜ &lt;!channel&gt;>*');
  });
  it.each([undefined, 'project_routes', 'unknown', true])('keeps the existing route boundary for mode %s', async mode => {
    const f = fixture(); f.config.previewMode = mode;
    await handleTaskUnfurl(f.payload, f.actions); expect(f.unfurls()).toEqual([]);
    expect(f.actions.actor).not.toHaveBeenCalled();
  });
  it.each([
    { is_ext_shared: true }, { is_shared: true }, { is_pending_ext_shared: true }, { is_org_shared: true },
    { is_ext_ws_shared: true }, { connected_team_ids: ['TOTHER'] },
    { context_team_id: 'TOTHER' }, { is_shared: undefined }, { is_ext_shared: undefined },
    { is_pending_ext_shared: undefined }, { pending_shared: ['TOTHER'] }, { shared_team_ids: ['TOTHER'] },
    { pending_connected_team_ids: ['TOTHER'] }, { is_archived: true }, { is_frozen: true },
    { is_im: true }, { is_mpim: true }, { is_member: false },
  ])('denies an unknown, external or unavailable channel %j', async patch => {
    const f = fixture(); Object.assign(f.channel, patch);
    await handleTaskUnfurl(f.payload, f.actions); expect(f.unfurls()).toEqual([]);
  });
  it('rechecks a channel that starts external sharing while cards are being read', async () => {
    const f = fixture(); f.slack.mockResolvedValueOnce({ channel: { ...f.channel } }).mockResolvedValueOnce({ channel: { ...f.channel, is_pending_ext_shared: true } });
    await handleTaskUnfurl(f.payload, f.actions); expect(f.actions.card).toHaveBeenCalled(); expect(f.unfurls()).toEqual([]);
  });
  it('honors a sharing mode revoked during card reads', async () => {
    const f = fixture(); f.actions.config.mockResolvedValueOnce({ ...f.config }).mockResolvedValueOnce({ ...f.config, previewMode: 'project_routes' });
    await handleTaskUnfurl(f.payload, f.actions); expect(f.unfurls()).toEqual([]);
  });
  it('keeps a linked title within Slack limits even with a long canonical path and escaped text', async () => {
    const f = fixture(), base = appUrl + '/' + 'a'.repeat(1800);
    f.actions.appUrl = base;
    f.payload.event.links = [{ url: base + '/?task=EX-12' }];
    const card = await f.actions.card(); card.task.title = '&'.repeat(300); f.actions.card.mockResolvedValue(card);
    await handleTaskUnfurl(f.payload, f.actions);
    const title = Object.values(f.unfurls()[0])[0] as Row;
    const block = title.blocks.find((item: Row) => item.type === 'section' && item.text);
    expect(block.text.text.length).toBeLessThanOrEqual(3000);
    expect(block.text.text).toContain('&amp;'); expect(block.text.text.endsWith('>*')).toBe(true);
  });
  it('still requires the trusted actor and each readable card', async () => {
    const f = fixture(); f.actions.actor.mockResolvedValueOnce(undefined as never);
    await handleTaskUnfurl(f.payload, f.actions); expect(f.unfurls()).toEqual([]);
    f.actions.card.mockResolvedValueOnce(undefined as never); f.actions.qaCard.mockResolvedValueOnce(undefined as never);
    await handleTaskUnfurl(f.payload, f.actions); expect(f.unfurls()).toEqual([]);
  });
});
