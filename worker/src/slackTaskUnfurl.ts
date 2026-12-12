import { fitText, mrkdwnLine } from './slackNotifyCore.ts';
import { matchingChannels } from './slackTaskRoutes.ts';

type Row = Record<string, any>;
export interface TaskUnfurlCard { task: Row; project: Row; status: Row }
export interface QaUnfurlCard {
  issue: Row; project: Row; stateLabel: string;
  assigneeName?: string; qaOwnerName?: string;
  priorityLabel?: string; severityLabel?: string; dueDate?: string | null;
}
interface GroupDmUnfurlActions {
  channelId: string;
  slack(method: string, body: Row): Promise<Row>;
  /** Verify an existing Slack identity without binding or mutating the account. */
  actor(payload: Row): Promise<Row | undefined>;
}
export interface TaskUnfurlActions {
  /** A deployment-owned app URL, including /demo on the cloud. Never a request host. */
  appUrl: string;
  actor(payload: Row): Promise<Row | undefined>;
  config(): Promise<Row | undefined>;
  card(actor: Row, task: string): Promise<TaskUnfurlCard | undefined>;
  /** Uses the same actor's canonical QA read; never an administrative issue lookup. */
  qaCard?(actor: Row, issueId: string): Promise<QaUnfurlCard | undefined>;
  groupDm?(channelId: string): GroupDmUnfurlActions | undefined;
  titleConsent?: ReturnType<typeof createTitleConsent>;
  slack(method: string, body: Row): Promise<Row>;
}
type RecordReference = { kind: 'task' | 'qa'; id: string };
type UnfurlLink = { url: string; reference: RecordReference };
export function isTaskUnfurlPayload(payload: Row): boolean {
  return payload?.type === 'event_callback' && payload.event?.type === 'link_shared';
}
const OPEN_LINK_ACTION = 'livo_unfurl_open_link';
/** URL buttons only navigate. ACK their signed unfurl interaction without resolving
 * an actor, opening a modal, or producing any message or business command. */
export function isTaskUnfurlOpenPayload(payload: Row): boolean {
  const isAppUnfurl = payload?.is_app_unfurl === true || payload?.container?.is_app_unfurl === true ||
    payload?.app_unfurl?.is_app_unfurl === true;
  return payload?.type === 'block_actions' && isAppUnfurl &&
    payload.container?.type === 'message_attachment' && Array.isArray(payload.actions) &&
    payload.actions.length === 1 && payload.actions[0]?.type === 'button' &&
    payload.actions[0].action_id === OPEN_LINK_ACTION;
}

/** Parse locally: neither this function nor its adapters fetch a supplied URL. */
export function recordFromUnfurlUrl(value: unknown, appUrl: string): RecordReference | undefined {
  if (typeof value !== 'string' || value.length > 2048) return;
  try {
    const base = new URL(appUrl), url = new URL(value);
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash ||
      url.origin !== base.origin || url.username || url.password || url.hash || url.toString().replace(/\|/g, '%7C').length > 2048) return;
    const path = base.pathname.replace(/\/+$/, '');
    const allowed = [path || '/', path + '/', ...(path === '' ? ['/demo', '/demo/'] : [])];
    if (!allowed.includes(url.pathname)) return;
    const keys = [...url.searchParams.keys()];
    if (keys.length !== 1 || (keys[0] !== 'task' && keys[0] !== 'qa')) return;
    const kind = keys[0], id = url.searchParams.get(kind) || '';
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(id)) return;
    return { kind, id };
  } catch { return; }
}
export function taskFromUnfurlUrl(value: unknown, appUrl: string): string | undefined {
  const reference = recordFromUnfurlUrl(value, appUrl);
  return reference?.kind === 'task' ? reference.id : undefined;
}
export function qaFromUnfurlUrl(value: unknown, appUrl: string): string | undefined {
  const reference = recordFromUnfurlUrl(value, appUrl);
  return reference?.kind === 'qa' ? reference.id : undefined;
}
function audience(config: Row | undefined, project: Row, kind: RecordReference['kind']): string[] {
  return matchingChannels({ routes: kind === 'qa' ? config?.qaRoutes : config?.routes }, project);
}
/** Additional manual sharing is an explicit workspace setting. Missing Slack
 * sharing metadata cannot authorize an audience outside the approved routes. */
function isInternalChannel(channel: Row, team: string): boolean {
  return channel.context_team_id === team && channel.is_shared === false &&
    channel.is_ext_shared === false && channel.is_pending_ext_shared === false &&
    channel.is_org_shared !== true && channel.is_ext_ws_shared !== true && channel.is_archived === false && channel.is_frozen !== true &&
    (!channel.shared_team_ids || (Array.isArray(channel.shared_team_ids) && channel.shared_team_ids.every((id: unknown) => id === team))) &&
    (!channel.pending_shared || (Array.isArray(channel.pending_shared) && channel.pending_shared.length === 0)) &&
    (!channel.connected_team_ids || (Array.isArray(channel.connected_team_ids) && channel.connected_team_ids.length === 0)) &&
    (!channel.pending_connected_team_ids || (Array.isArray(channel.pending_connected_team_ids) && channel.pending_connected_team_ids.length === 0));
}
function allowedPreview(config: Row | undefined, project: Row, kind: RecordReference['kind'], channel: Row, team: string): boolean {
  return !project.is_archived && (audience(config, project, kind).includes(channel.id) ||
    (config?.previewMode === 'internal_channels' && isInternalChannel(channel, team)));
}
function qaText(card: QaUnfurlCard): string {
  const issue = card.issue;
  const owner = (id: unknown, name: unknown) => typeof name === 'string' && name
    ? mrkdwnLine(name, 100) : id ? '待確認' : '未指派';
  const lines = [
    '*Bug · ' + mrkdwnLine(issue.title, 300) + '*',
    '專案：' + mrkdwnLine(card.project.name, 100) + '　狀態：' + mrkdwnLine(card.stateLabel, 100),
    '修復：' + owner(issue.assigneeId, card.assigneeName) + '　QA：' + owner(issue.qaOwnerId, card.qaOwnerName),
  ];
  if (card.priorityLabel || card.severityLabel) lines.push(
    '優先級：' + mrkdwnLine(card.priorityLabel || '未設定', 100) + '　嚴重度：' + mrkdwnLine(card.severityLabel || '未設定', 100));
  if (card.dueDate) lines.push('截止：' + mrkdwnLine(card.dueDate, 40));
  return lines.join('\n');
}
function previewField(label: string, value: unknown, limit = 100): Row {
  return { type: 'mrkdwn', verbatim: true, text: '*' + label + '*\n' + mrkdwnLine(value, limit) };
}
function ownerLabel(id: unknown, name: unknown): string {
  return typeof name === 'string' && name ? name : id ? '待確認' : '未指派';
}
function previewAttachment(url: string, kind: RecordReference['kind'], title: unknown,
  fields: Row[], fallback: string, taskKey?: unknown): Row {
  // Keep the title in a section (300 characters), not the 150-character header.
  // Plain-text header content must not contain mrkdwn's escaped HTML entities.
  const key = typeof taskKey === 'string'
    ? taskKey.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+/gu, ' ').trim().slice(0, 80) : '';
  const isTask = kind === 'task';
  const href = new URL(url).toString().replace(/\|/g, '%7C');
  const linkedTitle = fitText(mrkdwnLine(title, 300).replace(/\|/g, '｜'), 2995 - href.length);
  return {
    color: isTask ? '#3B82F6' : '#D97706',
    fallback,
    blocks: [
      { type: 'header', text: { type: 'plain_text', emoji: false,
        text: isTask ? 'LIVO · 任務' + (key ? ' ' + key : '') : 'LIVO · Bug' } },
      { type: 'section', text: { type: 'mrkdwn', verbatim: true, text: '*<' + href + '|' + linkedTitle + '>*' } },
      { type: 'divider' },
      { type: 'section', fields },
      { type: 'actions', elements: [{ type: 'button', action_id: OPEN_LINK_ACTION,
        text: { type: 'plain_text', emoji: false, text: isTask ? '開啟任務' : '開啟 Bug' },
        url: new URL(url).toString(),
        accessibility_label: isTask ? '在 LIVO 開啟任務卡片' : '在 LIVO 開啟 Bug 卡片' }] },
    ],
  };
}
function qaAttachment(url: string, card: QaUnfurlCard): Row {
  const fields = [previewField('專案', card.project.name), previewField('狀態', card.stateLabel),
    previewField('修復負責人', ownerLabel(card.issue.assigneeId, card.assigneeName)),
    previewField('QA 負責人', ownerLabel(card.issue.qaOwnerId, card.qaOwnerName)),
    previewField('優先級', card.priorityLabel || '未設定'), previewField('嚴重度', card.severityLabel || '未設定')];
  if (card.dueDate) fields.push(previewField('截止日', card.dueDate, 40));
  return previewAttachment(url, 'qa', card.issue.title, fields, qaText(card));
}

const SLACK_CONVERSATION_ID = /^[CG][A-Z0-9]+$/;
const SLACK_USER_ID = /^[UW][A-Z0-9]+$/;

export function createGroupDmUnfurlActions(channelId: string, actor: GroupDmUnfurlActions['actor'],
  reader: GroupDmUnfurlActions['slack']): GroupDmUnfurlActions | undefined {
  if (!SLACK_CONVERSATION_ID.test(channelId)) return;
  return {
    channelId,
    actor,
    slack(method, body) {
      if (method === 'auth.test' ||
        ((method === 'conversations.info' || method === 'conversations.members') && body.channel === channelId)) {
        return reader(method, body);
      }
      throw new Error('slack_group_read_forbidden');
    },
  };
}

function isInternalGroupDm(channel: Row, team: string): boolean {
  const sameTeamOnly = (value: unknown) => value === undefined ||
    (Array.isArray(value) && value.every(id => id === team));
  const emptyIfPresent = (value: unknown) => value === undefined ||
    (Array.isArray(value) && value.length === 0);
  // Slack can mark an MPIM as both is_channel and is_mpim. Its MPIM type,
  // exact workspace and explicit primary sharing status establish the audience.
  return channel.is_mpim === true && channel.is_private === true && channel.is_im === false &&
    (channel.is_channel === undefined || typeof channel.is_channel === 'boolean') &&
    channel.context_team_id === team && channel.is_shared === false && channel.is_archived === false &&
    [channel.is_ext_shared, channel.is_pending_ext_shared, channel.is_org_shared,
      channel.is_ext_ws_shared, channel.is_frozen].every(value => value === undefined || value === false) &&
    [channel.internal_team_ids, channel.shared_team_ids].every(sameTeamOnly) &&
    [channel.pending_shared, channel.connected_team_ids, channel.pending_connected_team_ids].every(emptyIfPresent);
}
const MAX_GROUP_DM_MEMBERS = 9;

async function groupDmMembers(group: GroupDmUnfurlActions, team: string): Promise<string[] | undefined> {
  const info = await group.slack('conversations.info', { channel: group.channelId, include_num_members: true });
  const channel = info.channel;
  if (info.ok !== true || !channel || channel.id !== group.channelId || !isInternalGroupDm(channel, team)) return;

  const members = new Set<string>(), cursors = new Set<string>();
  let cursor = '';
  do {
    const page = await group.slack('conversations.members', {
      channel: group.channelId, limit: MAX_GROUP_DM_MEMBERS, ...(cursor ? { cursor } : {}),
    });
    if (page.ok !== true || !Array.isArray(page.members) ||
      (page.response_metadata !== undefined && (!page.response_metadata || typeof page.response_metadata !== 'object' ||
        Array.isArray(page.response_metadata)))) return;
    for (const id of page.members) {
      if (typeof id !== 'string' || !SLACK_USER_ID.test(id) || members.has(id)) return;
      members.add(id);
      if (members.size > MAX_GROUP_DM_MEMBERS) return;
    }
    const next = page.response_metadata?.next_cursor === undefined ? '' : page.response_metadata.next_cursor;
    if (typeof next !== 'string' || next.length > 1024 || cursors.has(next)) return;
    if (next) cursors.add(next);
    if (cursors.size >= MAX_GROUP_DM_MEMBERS) return;
    cursor = next;
  } while (cursor);

  if (members.size < 3 || (channel.num_members != null && channel.num_members !== members.size)) return;
  return [...members].sort();
}

async function readableTitle(actions: TaskUnfurlActions, actor: Row, reference: RecordReference) {
  if (reference.kind === 'qa') {
    const card = await actions.qaCard?.(actor, reference.id);
    if (!card || card.issue.id !== reference.id || card.issue.projectId !== card.project.id ||
      card.project.is_archived || typeof card.issue.title !== 'string' || !card.issue.title.trim()) return;
    return { id: card.issue.id, projectId: card.project.id, title: card.issue.title };
  }
  const card = await actions.card(actor, reference.id);
  if (!card || typeof card.task.id !== 'string' || !card.task.id || !card.task.project_id ||
    card.task.project_id !== card.project.id || !card.task.status_id ||
    card.task.status_id !== card.status.id || card.project.is_archived ||
    typeof card.task.title !== 'string' || !card.task.title.trim()) return;
  return { id: card.task.id, projectId: card.project.id, title: card.task.title };
}

function titleAttachment(url: string, value: string) {
  const href = new URL(url).toString().replace(/\|/g, '%7C');
  const title = fitText(mrkdwnLine(value, 300).replace(/\|/g, '｜'), 2995 - href.length);
  return {
    fallback: title,
    blocks: [{ type: 'section', text: { type: 'mrkdwn', verbatim: true, text: '<' + href + '|' + title + '>' } }],
  };
}

const SHARE_TITLES = 'livo_confirm_card_titles';
const CONSENT_MS = 10 * 60 * 1000;

/** The button authorizes only the titles shown privately, on the original message.
 * Recompute the proof with fresh, sender-scoped reads when the button is pressed. */
export function createTitleConsent(secret: string | undefined, workspace: string, actor: TaskUnfurlActions['actor']) {
  if (!secret || !workspace) return;
  const encoder = new TextEncoder();
  return {
    actor,
    async proof(data: unknown[]) {
      const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const input = JSON.stringify([SHARE_TITLES, workspace, ...data]);
      const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(input)));
      return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    },
  };
}

export function isTitleConsentAction(payload: Row): boolean {
  return payload?.type === 'block_actions' && payload.actions?.[0]?.action_id === SHARE_TITLES;
}

type TitleRequest = { team: string; user: string; channel: string; ts: string; urls: string[]; expires: number };

async function authorizedTitles(actions: TaskUnfurlActions, request: TitleRequest) {
  const { team, user, channel, ts, urls, expires } = request;
  const consent = actions.titleConsent;
  if (!consent || !Array.isArray(urls) || !urls.length || urls.length > 5 ||
    [team, user, channel, ts].some(value => typeof value !== 'string') ||
    !Number.isSafeInteger(expires) || expires < Date.now() || expires > Date.now() + CONSENT_MS ||
    !/^T[A-Z0-9]+$/.test(team) || !SLACK_USER_ID.test(user) || !/^[CGD][A-Z0-9]+$/.test(channel) ||
    channel === 'COMPOSER' || !/^\d{1,20}\.\d{1,10}$/.test(ts)) return;
  const actor = await consent.actor({ team_id: team, user_id: user });
  if (!actor?.id || actor.team !== team || actor.slack_user !== user) return;
  const unfurls: Record<string, ReturnType<typeof titleAttachment>> = {};
  const cards = [];
  for (const url of new Set(urls)) {
    const reference = recordFromUnfurlUrl(url, actions.appUrl);
    if (!reference) return;
    const card = await readableTitle(actions, actor, reference);
    if (!card) continue;
    unfurls[url] = titleAttachment(url, card.title);
    cards.push([url, card.id, card.projectId, card.title]);
  }
  if (!cards.length) return;
  const proof = await consent.proof([team, user, actor.id, channel, ts, expires, cards]);
  const config = await actions.config();
  if (config?.enabled !== true || config.teamId !== team || config.previewMode !== 'internal_channels') return;
  return { unfurls, proof, locale: String(actor.locale || '') };
}

/** user_auth_blocks is private to the poster. It never attaches a title to the message. */
async function offerTitleConsent(actions: TaskUnfurlActions, team: string, event: Row, links: UnfurlLink[]): Promise<Row> {
  if (!actions.titleConsent || event.bot_id || event.is_unfurl_refresh) return {};
  const request: TitleRequest = { team, user: event.user, channel: event.channel, ts: event.message_ts,
    urls: links.map(link => link.url), expires: Date.now() + CONSENT_MS };
  const allowed = await authorizedTitles(actions, request);
  if (!allowed) return {};
  // Slack limits button values to 2,000 characters. Omit the configured base
  // from each URL, retaining the exact posted spelling in the signed proof.
  const base = actions.appUrl.replace(/\/+$/, '');
  const urls = Object.keys(allowed.unfurls).map(url => url.startsWith(base) ? url.slice(base.length) : url);
  const value = JSON.stringify({ ...request, urls, proof: allowed.proof });
  if (value.length > 2000) return {};
  const [question, button] = /^en/i.test(allowed.locale)
    ? ['Share these titles with everyone in this conversation, including anyone without card access?', 'Share titles']
    : /^zh[-_](CN|Hans)/i.test(allowed.locale)
      ? ['要让此对话中的所有人看到以下标题吗？包括没有卡片权限的成员。', '分享标题']
      : ['要讓這個對話裡的所有人看到以下標題嗎？包括沒有卡片權限的成員。', '分享標題'];
  await actions.slack('chat.unfurl', { channel: request.channel, ts: request.ts,
    user_auth_message: question, user_auth_blocks: [
      { type: 'section', text: { type: 'plain_text', text: question } },
      ...Object.values(allowed.unfurls).map(item => ({ type: 'section', text: { type: 'plain_text', text: item.fallback } })),
      { type: 'actions', elements: [{ type: 'button', action_id: SHARE_TITLES, value, text: { type: 'plain_text', text: button } }] },
    ] });
  return {};
}

export async function confirmSharedTitles(payload: Row, actions?: TaskUnfurlActions): Promise<void> {
  if (!actions?.titleConsent || !isTitleConsentAction(payload) || payload.actions.length !== 1) return;
  const action = payload.actions[0];
  if (action.type !== 'button' || typeof action.value !== 'string' || action.value.length > 2000) return;
  let request: TitleRequest & { proof: string };
  try { request = JSON.parse(action.value); } catch { return; }
  if (!request || typeof request.proof !== 'string' || !/^[a-f0-9]{64}$/.test(request.proof) || request.team !== payload.team?.id ||
    request.user !== payload.user?.id || request.channel !== (payload.channel?.id || payload.container?.channel_id)) return;
  if (!Array.isArray(request.urls) || request.urls.some(url => typeof url !== 'string')) return;
  const base = actions.appUrl.replace(/\/+$/, '');
  request.urls = request.urls.map(url => /^[/?]/.test(url) ? base + url : url);
  const allowed = await authorizedTitles(actions, request);
  if (!allowed || Date.now() > request.expires) return;
  let difference = 0;
  for (let i = 0; i < allowed.proof.length; i++) difference |= allowed.proof.charCodeAt(i) ^ request.proof.charCodeAt(i);
  if (difference !== 0) return;
  await actions.slack('chat.unfurl', { channel: request.channel, ts: request.ts, unfurls: allowed.unfurls });
}

async function handleGroupDmUnfurl(actions: TaskUnfurlActions, group: GroupDmUnfurlActions,
  event: Row, team: string, links: UnfurlLink[], offer: () => Promise<Row>): Promise<Row> {
  const [reader, bot] = await Promise.all([group.slack('auth.test', {}), actions.slack('auth.test', {})]);
  if (reader.ok !== true || bot.ok !== true || reader.team_id !== team || bot.team_id !== team ||
    !SLACK_USER_ID.test(reader.user_id || '') || !SLACK_USER_ID.test(bot.user_id || '') ||
    !/^B[A-Z0-9]+$/.test(bot.bot_id || '') ||
    (reader.bot_id !== undefined && (reader.bot_id !== bot.bot_id || reader.user_id !== bot.user_id)) ||
    event.user === bot.user_id) return {};
  // Private channels and group DMs share Slack ID formats. An inaccessible
  // conversation can only receive a private consent prompt, never an automatic title.
  const members = await groupDmMembers(group, team).catch((error: unknown): undefined => {
    if (!isConversationAccessError(error)) throw error;
    return undefined;
  });
  if (!members) return offer();
  if (!members.includes(event.user) || !members.includes(reader.user_id)) return {};

  const recipients = members.filter(user => user !== bot.user_id);
  const resolved = await Promise.all(recipients.map(user => group.actor({ user_id: user, team_id: team })));
  const actors = new Map<string, Row>();
  const memberIds = new Set<string>();
  for (const [index, user] of recipients.entries()) {
    const actor = resolved[index];
    if (!actor || actor.team !== team || actor.slack_user !== user || typeof actor.id !== 'string' ||
      !actor.id || memberIds.has(actor.id)) return offer();
    actors.set(user, actor);
    memberIds.add(actor.id);
  }
  const sender = actors.get(event.user);
  if (!sender) return {};
  const unfurls: Row = {};
  const seen = new Set<string>();
  for (const link of links) {
    if (seen.has(link.url)) continue;
    seen.add(link.url);
    const card = await readableTitle(actions, sender, link.reference);
    if (!card) continue;
    const subject = { kind: link.reference.kind, id: card.id };
    const reads = await Promise.all(recipients.filter(user => user !== event.user)
      .map(user => readableTitle(actions, actors.get(user)!, subject)));
    if (reads.some(read => !read || read.id !== card.id || read.projectId !== card.projectId || read.title !== card.title)) continue;
    unfurls[link.url] = titleAttachment(link.url, card.title);
  }
  if (!Object.keys(unfurls).length) return offer();
  const [freshConfig, freshMembers] = await Promise.all([actions.config(), groupDmMembers(group, team)]);
  if (freshConfig?.enabled !== true || freshConfig.teamId !== team || actions.groupDm?.(event.channel)?.channelId !== event.channel ||
    !freshMembers || freshMembers.length !== members.length || !freshMembers.every((id, index) => id === members[index])) return {};
  await actions.slack('chat.unfurl', { channel: event.channel, ts: event.message_ts, unfurls });
  return {};
}

function isOrdinarySlackChannel(channel: Row | undefined, id: string): channel is Row {
  return !!channel && channel.id === id && channel.is_im === false && channel.is_mpim === false &&
    (channel.is_channel === true || channel.is_group === true);
}

function isConversationAccessError(error: unknown): boolean {
  const code = error instanceof Error && 'slackError' in error ? error.slackError : undefined;
  return code === 'channel_not_found' || code === 'not_in_channel' || code === 'missing_scope';
}

/** Posted links may be unfurled to a configured channel audience or a group DM
 * whose current participants can all read the card. */
export async function handleTaskUnfurl(payload: Row, actions?: TaskUnfurlActions,
  queueGroupPreview?: (work: Promise<Row>) => void): Promise<Row> {
  if (!actions || !isTaskUnfurlPayload(payload)) return {};
  const event = payload.event, team = payload.team_id;
  if ((event.source !== undefined && event.source !== 'conversations_history') ||
    typeof event.channel !== 'string' || !/^[CGD][A-Z0-9]+$/.test(event.channel) || event.channel === 'COMPOSER' ||
    typeof event.message_ts !== 'string' || !/^\d{1,20}\.\d{1,10}$/.test(event.message_ts) ||
    typeof team !== 'string' || !/^T[A-Z0-9]+$/.test(team) ||
    typeof event.user !== 'string' || !SLACK_USER_ID.test(event.user) || !Array.isArray(event.links) ||
    [payload.context_team_id, event.user_team].some(id => id !== undefined && id !== team)) return {};
  const links: UnfurlLink[] = event.links.slice(0, 5).map((link: Row) => ({ url: link?.url, reference: recordFromUnfurlUrl(link?.url, actions.appUrl) }))
    .filter((link: { url: unknown; reference?: RecordReference }): link is UnfurlLink =>
      typeof link.url === 'string' && !!link.reference);
  if (!links.length) return {};
  const config = await actions.config();
  if (config?.enabled !== true || config.teamId !== team) return {};
  const offer = async () => config.previewMode === 'internal_channels'
    ? offerTitleConsent(actions, team, event, links) : {};
  if (event.channel.startsWith('D')) return offer();
  const group = actions.groupDm?.(event.channel);
  const allowsChannelPreview = config.previewMode === 'internal_channels' || links.some(({ reference }) => {
    const routes = reference.kind === 'qa' ? config.qaRoutes : config.routes;
    return Array.isArray(routes) && routes.some((route: Row) => route?.enabled !== false &&
      route?.channelId === event.channel && (route.projectId || route.lineId));
  });
  // Slack uses C/G IDs for both kinds. Resolve the ordinary audience first so
  // eligible channel previews keep their route and delivery behavior.
  const channel = allowsChannelPreview ? (await actions.slack('conversations.info', { channel: event.channel })
    .catch((error: unknown): undefined => {
      if (!isConversationAccessError(error)) throw error;
      return undefined;
    }))?.channel : undefined;
  if (!isOrdinarySlackChannel(channel, event.channel)) {
    if (!group || group.channelId !== event.channel || channel?.is_im === true) return offer();
    const work = handleGroupDmUnfurl(actions, group, event, team, links, offer);
    if (!queueGroupPreview) return work;
    queueGroupPreview(work);
    return {};
  }
  if (channel.is_member !== true) return offer();
  const actor = await actions.actor({ ...payload, user_id: event.user, team_id: team });
  if (!actor || actor.team !== team || actor.slack_user !== event.user) return {};
  const cards: Array<{ url: string; kind: RecordReference['kind']; project: Row; attachment: Row }> = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (seen.has(link.url)) continue;
    seen.add(link.url);
    if (link.reference.kind === 'qa') {
      const card = await actions.qaCard?.(actor, link.reference.id);
      if (!card || !card.issue?.projectId || card.project.id !== card.issue.projectId ||
        card.issue.id !== link.reference.id || !card.stateLabel || !allowedPreview(config, card.project, 'qa', channel, team)) continue;
      cards.push({ url: link.url, kind: 'qa', project: card.project, attachment: qaAttachment(link.url, card) });
    } else {
      const card = await actions.card(actor, link.reference.id);
      if (!card || !card.task.project_id || card.project.id !== card.task.project_id ||
        card.status.id !== card.task.status_id || !allowedPreview(config, card.project, 'task', channel, team)) continue;
      const key = mrkdwnLine(card.task.task_key, 80), title = mrkdwnLine(card.task.title, 300);
      const fallback = '*' + (key ? key + ' · ' : '') + title + '*\n專案：' + mrkdwnLine(card.project.name, 100) +
        '　狀態：' + mrkdwnLine(card.status.name, 100);
      cards.push({ url: link.url, kind: 'task', project: card.project,
        attachment: previewAttachment(link.url, 'task', card.task.title,
          [previewField('專案', card.project.name), previewField('狀態', card.status.name)], fallback, card.task.task_key) });
    }
  }
  if (!cards.length) return offer();
  const freshConfig = await actions.config();
  if (freshConfig?.enabled !== true || freshConfig.teamId !== team) return {};
  // A channel can become shared while its cards are being read. Recheck any
  // added internal-channel audience immediately before publishing its preview.
  const needsFreshChannel = cards.some(({ kind, project }) => !audience(freshConfig, project, kind).includes(event.channel));
  const freshChannel = needsFreshChannel
    ? (await actions.slack('conversations.info', { channel: event.channel })).channel : channel;
  if (!isOrdinarySlackChannel(freshChannel, event.channel) || freshChannel.is_member !== true) return {};
  const unfurls: Row = {};
  for (const { url, kind, project, attachment } of cards) {
    if (!allowedPreview(freshConfig, project, kind, freshChannel, team)) continue;
    unfurls[url] = attachment;
  }
  if (Object.keys(unfurls).length) await actions.slack('chat.unfurl', { channel: event.channel, ts: event.message_ts, unfurls });
  return {};
}
