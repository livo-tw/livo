// Slack integration — port of the slack-notify / slack-channels / slack-digest
// Edge Functions. Talks to the Slack Web API directly (Bearer SLACK_BOT_TOKEN)
// instead of the old Lovable connector gateway.
//
// Exports (see index.ts):
//   handleSlackNotify(c)   — POST /api/functions/slack-notify   (member JWT)
//   handleSlackChannels(c) — POST /api/functions/slack-channels (member JWT)
//   runSlackDigest(env,ctx)— hourly cron entrypoint (scheduled())
//
// The request only names an event: task, project, actor and DM recipients are
// read from D1, messages are built and escaped by ../slackNotifyCore (shared
// with the Docker slack-notify), and caller-built blocks are never posted.

import type { Context } from 'hono';
import type { AppContext, AuthCtx, Ctx, Env } from '../env';
import { appBaseUrl, DEFAULT_WORKSPACE, isDemoWorkspace } from '../env';
import { TABLES } from '../tables';
import { rowToWire, type TableMeta } from '../meta';
import { checkProfessional } from '../license';
import { slackLinkDisabled, slackLinkDisabledMembers } from '../slackLink';
import { typedMentions, withoutPickedMentionLabels, type MentionPerson } from '../mentionMatching';
import { commentMentionIds, commentPlainText, dmRecipients, mrkdwn, mrkdwnLine, notifyChannelId, notifyDetails, NOTIFY_TASK_TYPES,
  reportMessage, requestedEmails, memberEmailIdentityVerified, slackDmEligible, slackErrorCode, taskChannelMessage, taskDmMessage, type DmReason, type NotifyFields } from '../slackNotifyCore';

// ─── Table meta (defensive fallback while tables.ts is authoritative) ──────

const FALLBACK_META: TableMeta = { pk: 'id', clientAccess: 'full' };
const metaFor = (table: string): TableMeta => TABLES[table] ?? FALLBACK_META;

// ─── Slack bot token resolution ────────────────────────────────────────────
// Customer-bound token (slack_config.bot_token, row id = workspace id, set
// from the app UI) wins; falls back to env.SLACK_BOT_TOKEN (instance-level
// secret) ONLY for workspace 'default' — a beta tenant must never inherit the
// instance token or its messages would land in the seller's Slack. This is
// what lets a self-host customer bind their OWN workspace without editing env.
export async function resolveSlackToken(env: Env, workspaceId: string): Promise<string | undefined> {
  try {
    const row = await env.DB.prepare('SELECT bot_token FROM slack_config WHERE id = ? LIMIT 1')
      .bind(workspaceId)
      .first<{ bot_token: string | null }>();
    if (row?.bot_token) return row.bot_token;
  } catch {
    /* slack_config table may not exist on a pre-migration DB — fall through */
  }
  return workspaceId === DEFAULT_WORKSPACE ? env.SLACK_BOT_TOKEN || undefined : undefined;
}

// ─── Small coercion helpers (robust regardless of registry completeness) ───

function asBool(v: unknown, dflt: boolean): boolean {
  if (v === null || v === undefined) return dflt;
  return !!v;
}

function asNumber(v: unknown, dflt: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}

function asStringArray(v: unknown): string[] | null {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  if (typeof v === 'string' && v !== '') {
    try {
      const p: unknown = JSON.parse(v);
      if (Array.isArray(p)) return p.filter((x): x is string => typeof x === 'string');
    } catch {
      /* not JSON */
    }
  }
  return null;
}

// ─── License gate (shared canonical check_license port, professional) ──────

const LICENSE_REQUIRED_BODY = {
  error: 'license_required',
  message: '此功能需要專業版授權。請聯繫 service@livo-tw.com 升級。',
} as const;

// ─── Slack Web API helpers ─────────────────────────────────────────────────

const SLACK_API = 'https://slack.com/api';

type SlackBlock = Record<string, unknown>;

interface SlackUser {
  id: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  profile?: { email?: string };
}

interface SlackApiResponse {
  ok: boolean;
  error?: string;
  ts?: string;
  channels?: { id: string; name?: string; is_private?: boolean; is_member?: boolean }[];
  channel?: { id: string };
  members?: SlackUser[];
  user?: SlackUser;
  response_metadata?: { next_cursor?: string };
}

/** Per-invocation Slack context. */
interface SlackCtx {
  token: string;
}

async function slackGet(
  sc: SlackCtx,
  method: string,
  params?: Record<string, string>
): Promise<SlackApiResponse> {
  const qs = params ? `?${new URLSearchParams(params).toString()}` : '';
  const resp = await fetch(`${SLACK_API}/${method}${qs}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${sc.token}` },
  });
  return (await resp.json()) as SlackApiResponse;
}

async function slackPost(
  sc: SlackCtx,
  method: string,
  body: Record<string, unknown>,
  verifyDelivery = false,
): Promise<SlackApiResponse> {
  const resp = await fetch(`${SLACK_API}/${method}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${sc.token}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(body),
  });
  const result = (await resp.json()) as SlackApiResponse;
  if (verifyDelivery && (resp.status >= 500 || typeof result?.ok !== 'boolean' ||
      (result.ok && (!resp.ok || typeof result.ts !== 'string' || !/^\d+\.\d+$/.test(result.ts))))) {
    throw new Error('slack_delivery_unconfirmed');
  }
  return result;
}

/**
 * Resolve a channel setting (name, '#name' or channel ID) to a channel ID the
 * bot can post to. A user or DM id is never accepted, so a member-supplied
 * target cannot turn into a direct message to an arbitrary person.
 */
async function resolveChannelId(sc: SlackCtx, setting: string): Promise<string | undefined> {
  const channels: NonNullable<SlackApiResponse['channels']> = [];
  let cursor = '';
  for (let page = 0; page < 5 && !/^[CG][A-Z0-9]{2,}$/.test(setting.trim()); page++) {
    const data = await slackGet(sc, 'conversations.list', {
      limit: '200',
      exclude_archived: 'true',
      types: 'public_channel,private_channel',
      ...(cursor ? { cursor } : {}),
    });
    if (!data.ok || !data.channels) break;
    channels.push(...data.channels);
    if (notifyChannelId(channels, setting)) break;
    cursor = data.response_metadata?.next_cursor || '';
    if (!cursor) break;
  }
  return notifyChannelId(channels, setting);
}

/**
 * Slack account for a member: email lookup only, and only a full workspace
 * member (no guests, bots or deactivated accounts). Display names are never
 * used — anyone can set a display name that matches a colleague.
 */
async function findSlackUserId(sc: SlackCtx, email: string, requireDestination = false): Promise<string | null> {
  if (!email) return null;
  try {
    const data = await slackGet(sc, 'users.lookupByEmail', { email });
    if (data.ok && data.user && slackDmEligible(data.user, email)) return data.user.id;
    if (requireDestination && !data.ok && data.error !== 'users_not_found') throw new Error('slack_destination_unavailable');
  } catch (error) {
    if (requireDestination) throw error;
  }
  return null;
}

/** conversations.open with a user → DM channel id. */
async function openDm(sc: SlackCtx, slackUserId: string, requireDestination = false): Promise<string | null> {
  const data = await slackPost(sc, 'conversations.open', { users: slackUserId });
  if (!data.ok || !data.channel) {
    if (requireDestination) throw new Error('slack_destination_unavailable');
    console.error(`[slack] conversations.open failed for ${slackUserId} — ${data.error}`);
    return null;
  }
  return data.channel.id;
}

async function postMessage(
  sc: SlackCtx,
  channel: string,
  text: string,
  blocks: SlackBlock[],
  username: string,
  iconEmoji: string,
  verifyDelivery = false,
): Promise<SlackApiResponse> {
  return slackPost(sc, 'chat.postMessage', {
    channel,
    text,
    blocks,
    unfurl_links: false,
    unfurl_media: false,
    username,
    icon_emoji: iconEmoji,
  }, verifyDelivery);
}

// ─── slack-notify ──────────────────────────────────────────────────────────

type Row = Record<string, unknown>;

const priorityEmoji: Record<string, string> = {
  highest: '🔴', high: '🟠', medium: '🟡', low: '🔵', lowest: '⚪',
  '最高': '🔴', '高': '🟠', '中': '🟡', '低': '🔵', '最低': '⚪',
};

const taskUrl = (env: Env, taskKey: string): string =>
  `${appBaseUrl(env)}/demo/?task=${encodeURIComponent(taskKey)}`;

const COMMENT_WINDOW_MS = 15 * 60 * 1000;
const COMMENT_CLOCK_SKEW_MS = 60 * 1000;
const ID = /^[\w-]{1,200}$/;

// ─── Notify settings (backup_settings single row) ──────────────────────────

interface NotifySettings {
  taskNotifyChannel: string;
  enabledTypes: string[];
  dmEnabled: boolean;
  dmStartHour: number;
  dmEndHour: number;
}

async function loadNotifySettings(env: Env, workspaceId: string): Promise<NotifySettings> {
  // SELECT * (not an explicit column list): DBs created before the dm_notify_*
  // columns existed would make an explicit SELECT throw "no such column",
  // which killed every slack-notify call. Missing fields fall back to defaults.
  const raw = await env.DB.prepare('SELECT * FROM backup_settings WHERE workspace_id = ? LIMIT 1')
    .bind(workspaceId)
    .first<Record<string, unknown>>();

  const row = raw ? rowToWire(raw, metaFor('backup_settings')) : {};
  const channel =
    (typeof row.task_notify_channel === 'string' && row.task_notify_channel) ||
    (typeof row.notify_channel === 'string' && row.notify_channel) ||
    '';
  return {
    taskNotifyChannel: channel,
    enabledTypes: asStringArray(row.task_notify_types) || [
      'task_created',
      'status_changed',
      'assignee_changed',
      'comment_added',
    ],
    dmEnabled: asBool(row.dm_notify_enabled, true),
    dmStartHour: asNumber(row.dm_notify_start_hour, 0),
    dmEndHour: asNumber(row.dm_notify_end_hour, 24),
  };
}

function personalDmInWindow({ dmEnabled, dmStartHour, dmEndHour }: NotifySettings): boolean {
  const hour = new Date(Date.now() + 8 * 60 * 60 * 1000).getUTCHours();
  return dmEnabled && (dmStartHour <= dmEndHour
    ? hour >= dmStartHour && hour < dmEndHour
    : hour >= dmStartHour || hour < dmEndHour);
}

/** Internal sender for command-driven notifications. The owning feature supplies live read authorization. */
export async function sendCommittedSlackDm(env: Env, ws: string, notice: {
  memberId: string;
  receiptId: string;
  text: string;
  blocks: SlackBlock[];
  authorizedEmail: () => Promise<string | null>;
}): Promise<'sent' | 'unavailable' | 'rejected' | 'claimed'> {
  if (isDemoWorkspace(env, ws) || !await checkProfessional(env, ws) || !personalDmInWindow(await loadNotifySettings(env, ws))) return 'unavailable';
  const token = await resolveSlackToken(env, ws);
  if (!token) return 'unavailable';
  const sc = { token };
  const email = await notice.authorizedEmail();
  if (!email || await slackLinkDisabled(env, ws, notice.memberId)) return 'unavailable';
  let dm: string | null;
  try {
    const user = await findSlackUserId(sc, email, true);
    dm = user ? await openDm(sc, user, true) : null;
  } catch {
    // Opening the destination cannot send a notice, so Email is safe here.
    return 'unavailable';
  }
  if (!dm) return 'unavailable';
  if (await resolveSlackToken(env, ws) !== token || !await checkProfessional(env, ws)
    || !personalDmInWindow(await loadNotifySettings(env, ws))
    || await slackLinkDisabled(env, ws, notice.memberId) || await notice.authorizedEmail() !== email) return 'unavailable';
  const receipt = await env.DB.prepare('INSERT OR IGNORE INTO qa_slack_receipts(id,workspace_id,created_at) VALUES(?,?,?)')
    .bind(notice.receiptId, ws, new Date().toISOString()).run();
  if (receipt.meta.changes === 0) return 'claimed';
  if (receipt.meta.changes !== 1) throw new Error('slack_delivery_claim_unconfirmed');
  // Transport failures or ambiguous post responses must not produce a second
  // message by Email. Only a definitive Slack rejection enables fallback.
  const posted = await postMessage(sc, dm, notice.text, notice.blocks, 'LIVO', ':bell:', true);
  return posted.ok ? 'sent' : 'rejected';
}

// ─── handleSlackNotify ─────────────────────────────────────────────────────

/**
 * Any member may call this. The request names an event (type, taskId, details)
 * and, for the web app's DMs, which of the task's own recipients to notify.
 */
export async function executeSlackNotify(env: Env, auth: AuthCtx, payload: Row): Promise<{ body: Row; status: number }> {
  const ws = auth.member.workspaceId;
  const reply = (body: Row, status = 200) => ({ body, status });
  const type = typeof payload.type === 'string' ? payload.type : '';
  if (type.startsWith('approval_') || String(payload.eventType ?? '').startsWith('approval_')) {
    return reply({ error: 'approval_command_required' }, 409);
  }
  const token = await resolveSlackToken(env, ws);
  if (!token) return reply({ error: 'slack_not_configured' });
  // License check — professional feature (caller's workspace)
  if (!(await checkProfessional(env, ws))) return reply(LICENSE_REQUIRED_BODY, 403);
  const sc: SlackCtx = { token };
  const settings = await loadNotifySettings(env, ws);

  if (type === 'report') {
    const target = typeof payload.channelTarget === 'string' && payload.channelTarget.trim() ? payload.channelTarget : settings.taskNotifyChannel;
    if (!target) return reply({ error: 'no_channel_configured' });
    const channelId = await resolveChannelId(sc, target);
    if (!channelId) return reply({ error: 'channel_not_found' }, 400);
    const message = reportMessage(payload.reportTitle, payload.reportContent, auth.member.name);
    const res = await postMessage(sc, channelId, message.text, message.blocks, 'PM 任務通知', ':clipboard:');
    if (!res.ok) {
      console.error('[slack] report post error:', slackErrorCode(res.error));
      return reply({ error: slackErrorCode(res.error) });
    }
    return reply({ success: true });
  }
  if (!NOTIFY_TASK_TYPES.includes(type)) return reply({ error: 'unknown_notify_type' }, 400);

  const taskId = typeof payload.taskId === 'string' && ID.test(payload.taskId) ? payload.taskId : '';
  const task = taskId ? await env.DB.prepare(
    'SELECT id, task_key, title, priority, project_id, status_id, assignee_id, reviewer_id FROM tasks WHERE workspace_id = ? AND id = ? LIMIT 1'
  ).bind(ws, taskId).first<Record<string, string | null>>() : null;
  if (!task) return reply({ error: 'task_unavailable' }, 404);
  const name = async (table: 'projects' | 'statuses' | 'members', id: string | null) => id
    ? (await env.DB.prepare(`SELECT name FROM ${table} WHERE workspace_id = ? AND id = ? LIMIT 1`).bind(ws, id).first<{ name: string }>())?.name
    : undefined;
  const [projectName, statusName, assigneeName] = await Promise.all([
    name('projects', task.project_id), name('statuses', task.status_id), name('members', task.assignee_id),
  ]);
  const details = notifyDetails(payload);
  const requested = requestedEmails(payload.dmTargets);
  let mentioned: string[] = [];
  let preview = details.commentPreview;
  let commentId: string | undefined;
  if (type === 'comment_added') {
    if (typeof payload.commentId !== 'string' || !ID.test(payload.commentId)) return reply({ error: 'comment_unavailable' }, 404);
    // A delayed request still names the same stored comment and its mentions.
    const comment = await env.DB.prepare(
      'SELECT content, created_at FROM comments WHERE workspace_id = ? AND task_id = ? AND user_id = ? AND id = ? LIMIT 1'
    ).bind(ws, task.id, auth.member.id, payload.commentId).first<{ content: string; created_at: string }>();
    const age = comment ? Date.now() - Date.parse(comment.created_at) : NaN;
    if (!comment || !(age >= -COMMENT_CLOCK_SKEW_MS && age < COMMENT_WINDOW_MS)) return reply({ error: 'comment_unavailable' }, 404);
    commentId = payload.commentId;
    mentioned = commentMentionIds(comment.content);
    preview = commentPlainText(comment.content);
    if (requested.size && settings.dmEnabled && preview.includes('@') && mentioned.length < 40) {
      const typedText = commentPlainText(withoutPickedMentionLabels(comment.content));
      if (typedText.includes('@')) {
        // Match against all active members in this workspace before narrowing to
        // requested addresses or eligible Slack accounts, so twins stay ambiguous.
        const directory = await env.DB.prepare('SELECT id,name,email FROM members WHERE workspace_id=? AND is_active=1')
          .bind(ws).all<MentionPerson>();
        const typed = typedMentions(typedText, directory.results).map(person => person.id).filter(id => ID.test(id));
        mentioned = [...new Set([...mentioned, ...typed])].slice(0, 40);
      }
    }
  }
  const fields: NotifyFields = {
    ...details, type, taskKey: task.task_key || '', taskTitle: task.title || '', projectName: projectName || '',
    actorName: auth.member.name, priority: task.priority || 'medium', commentPreview: preview,
    assigneeName: assigneeName || details.assigneeName, statusName: statusName || details.statusName,
  };
  const url = taskUrl(env, fields.taskKey);
  const commentDeliveries: Array<() => Promise<SlackApiResponse>> = [];
  const deliver = async (channel: string, message: ReturnType<typeof taskChannelMessage>, icon: string) => {
    const send = () => postMessage(sc, channel, message.text, message.blocks, 'PM 任務通知', icon, !!commentId);
    if (commentId) {
      commentDeliveries.push(send);
      return;
    }
    const result = await send();
    if (!result.ok) console.error('[slack] task notice error:', slackErrorCode(result.error));
  };

  // Channel notification if this type is enabled and a channel is set
  if (settings.taskNotifyChannel && settings.enabledTypes.includes(type)) {
    const channelId = await resolveChannelId(sc, settings.taskNotifyChannel);
    if (!channelId && commentId) return reply({ error: 'channel_not_found' }, 400);
    if (channelId) await deliver(channelId, taskChannelMessage(fields, url), ':clipboard:');
  }

  // DMs: only the task's own recipients, narrowed by the request.
  const allowed = dmRecipients(type, task, auth.member.id, mentioned);
  if (allowed.size > 0 && requested.size > 0) {
    if (personalDmInWindow(settings)) {
      const ids = [...allowed.keys()];
      const { results } = await env.DB.prepare(
        `SELECT id, email, email_identity_verified FROM members WHERE workspace_id = ? AND is_active = 1 AND id IN (${ids.map(() => '?').join(',')})`
      ).bind(ws, ...ids).all<{ id: string; email: string; email_identity_verified?: unknown }>();
      // Members who unlinked Slack in My settings get no direct messages.
      const unlinked = await slackLinkDisabledMembers(env, ws, ids);
      const targets = (results || []).filter((m) => memberEmailIdentityVerified(m) && !unlinked.has(m.id) && typeof m.email === 'string' && requested.has(m.email.trim().toLowerCase()));
      const prepared = await Promise.allSettled(targets.map(async (m) => {
        const slackUserId = await findSlackUserId(sc, m.email.trim(), !!commentId);
        const dm = slackUserId ? await openDm(sc, slackUserId, !!commentId) : null;
        if (!dm) return;
        await deliver(dm, taskDmMessage(fields, allowed.get(m.id) as DmReason, url), ':bell:');
      }));
      if (commentId && prepared.some(result => result.status === 'rejected')) return reply({ error: 'comment_destination_unavailable' }, 502);
    } else {
      console.log('[slack] DM skipped: disabled or outside the notify window');
    }
  }
  if (commentId && commentDeliveries.length) {
    // Use the private receipt ledger. Keep this claim after an uncertain post:
    // the legacy path cannot safely replay some or all of its destinations.
    const receiptId = `task-comment-v1:${JSON.stringify([ws, commentId])}`;
    let claimed: number | undefined;
    try {
      const receipt = await env.DB.prepare('INSERT OR IGNORE INTO qa_slack_receipts(id,workspace_id,created_at) VALUES(?,?,?)')
        .bind(receiptId, ws, new Date().toISOString()).run();
      claimed = receipt.meta.changes;
    } catch {
      return reply({ error: 'comment_claim_unconfirmed' }, 502);
    }
    if (claimed === 0) return reply({ success: true, duplicate: true });
    if (claimed !== 1) return reply({ error: 'comment_claim_unconfirmed' }, 502);
    const outcomes = await Promise.allSettled(commentDeliveries.map(send => send()));
    if (outcomes.some(result => result.status === 'rejected')) return reply({ error: 'comment_delivery_unknown' }, 502);
    if (outcomes.some(result => result.status === 'fulfilled' && !result.value.ok)) return reply({ error: 'comment_delivery_failed' }, 502);
  }
  return reply({ success: true });
}

export async function handleSlackNotify(c: Context<AppContext>): Promise<Response> {
  const env = c.env;
  const auth = c.get('auth');
  try {
    const payload: unknown = await c.req.json();
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return c.json({ error: 'invalid_request' }, 400);
    const result = await executeSlackNotify(env, auth, payload as Row);
    return c.json(result.body, result.status as 200 | 400 | 403 | 404 | 409 | 502);
  } catch {
    console.error('[slack] notify failed');
    return c.json({ error: 'notify_failed' }, 500);
  }
}

// ─── handleSlackChannels ───────────────────────────────────────────────────

export async function handleSlackChannels(c: Context<AppContext>): Promise<Response> {
  const token = await resolveSlackToken(c.env, c.get('auth').member.workspaceId);
  if (!token) return c.json({ error: 'slack_not_configured' });

  try {
    const sc: SlackCtx = { token };
    const data = await slackGet(sc, 'conversations.list', {
      limit: '200',
      exclude_archived: 'true',
      types: 'public_channel,private_channel',
    });
    if (!data.ok) {
      return c.json({ error: data.error }, 500);
    }
    // is_member drives the frontend「需先 /invite bot 到此頻道」hint — the most
    // common customer-setup failure is picking a channel the bot isn't in.
    const channels = (data.channels || []).map((ch) => ({
      id: ch.id,
      name: ch.name,
      is_private: ch.is_private || false,
      is_member: ch.is_member || false,
    }));
    return c.json({ channels });
  } catch (err) {
    console.error('[slack] channels error:', err);
    return c.json({ error: 'slack_channels_unavailable' }, 500);
  }
}

// ─── slack-digest (hourly cron) ────────────────────────────────────────────

interface TaskRow {
  task_key: string;
  title: string;
  priority: string | null;
  status_id: string | null;
  project_id: string | null;
  due_date: string | null;
  completed_at?: string | null;
}

interface TaskInfo {
  taskKey: string;
  title: string;
  priority: string;
  statusName: string;
  projectName: string;
  dueDate?: string;
}

async function queryTaskRows(env: Env, sql: string, binds: unknown[]): Promise<TaskRow[]> {
  const stmt = binds.length ? env.DB.prepare(sql).bind(...binds) : env.DB.prepare(sql);
  const { results } = await stmt.all<Record<string, unknown>>();
  const meta = metaFor('tasks');
  return (results || []).map((r) => rowToWire(r, meta) as unknown as TaskRow);
}

async function getAssignedTasks(
  env: Env,
  ws: string,
  memberId: string,
  terminalStatusIds: string[]
): Promise<TaskRow[]> {
  let sql =
    'SELECT task_key, title, priority, status_id, project_id, due_date FROM tasks WHERE workspace_id = ? AND assignee_id = ?';
  const binds: unknown[] = [ws, memberId];
  if (terminalStatusIds.length > 0) {
    sql += ` AND status_id NOT IN (${terminalStatusIds.map(() => '?').join(',')})`;
    binds.push(...terminalStatusIds);
  }
  return queryTaskRows(env, sql, binds);
}

async function getReviewTasks(
  env: Env,
  ws: string,
  memberId: string,
  reviewStatusIds: string[]
): Promise<TaskRow[]> {
  if (reviewStatusIds.length === 0) return [];
  const sql = `SELECT task_key, title, priority, status_id, project_id, due_date FROM tasks WHERE workspace_id = ? AND reviewer_id = ? AND status_id IN (${reviewStatusIds.map(() => '?').join(',')})`;
  return queryTaskRows(env, sql, [ws, memberId, ...reviewStatusIds]);
}

function enrichTasks(
  tasks: TaskRow[],
  statusMap: Map<string, string>,
  projectMap: Map<string, string>
): TaskInfo[] {
  // Escaped once here: every digest and report line is Slack mrkdwn.
  return tasks.map((t) => ({
    taskKey: t.task_key,
    title: mrkdwnLine(t.title, 200),
    priority: t.priority || 'medium',
    statusName: mrkdwnLine(statusMap.get(t.status_id || '') || '未知'),
    projectName: mrkdwnLine(projectMap.get(t.project_id || '') || '—'),
    dueDate: t.due_date ? mrkdwnLine(t.due_date, 20) : undefined,
  }));
}

// ── Digest builder ──

function buildDigestBlocks(
  env: Env,
  memberName: string,
  assigned: TaskInfo[],
  review: TaskInfo[]
): SlackBlock[] {
  const link = (t: TaskInfo) => `<${taskUrl(env, t.taskKey)}|${mrkdwnLine(t.taskKey, 40)}>`;
  const lines: string[] = [];
  lines.push(`📋 *${mrkdwnLine(memberName)} 的任務摘要*`);
  lines.push('');

  if (assigned.length > 0) {
    lines.push(`*待辦任務（${assigned.length} 項）：*`);
    for (const t of assigned.slice(0, 15)) {
      const pe = priorityEmoji[t.priority] || '🟡';
      const due = t.dueDate ? ` | 📅 ${t.dueDate}` : '';
      lines.push(`  ${pe} ${link(t)} ${t.title}${due}`);
    }
    if (assigned.length > 15) lines.push(`  _(還有 ${assigned.length - 15} 項)_`);
    lines.push('');
  }

  if (review.length > 0) {
    lines.push(`*待驗收任務（${review.length} 項）：*`);
    for (const t of review.slice(0, 10)) {
      const pe = priorityEmoji[t.priority] || '🟡';
      lines.push(`  ${pe} ${link(t)} ${t.title}`);
    }
    if (review.length > 10) lines.push(`  _(還有 ${review.length - 10} 項)_`);
    lines.push('');
  }

  if (assigned.length === 0 && review.length === 0) {
    lines.push('✅ 目前沒有待辦或待驗收任務，太棒了！');
  }

  return [
    { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } },
    { type: 'divider' },
  ];
}

// ── Report builders ──

interface ReportData {
  today: string;
  completed: TaskInfo[];
  inProgress: TaskInfo[];
  overdue: TaskInfo[];
  upcoming: TaskInfo[];
  allTasks: TaskInfo[];
}

function buildDefaultDailyReport(env: Env, memberName: string, data: ReportData): string {
  const link = (t: TaskInfo) => `<${taskUrl(env, t.taskKey)}|${mrkdwnLine(t.taskKey, 40)}>`;
  const lines: string[] = [];
  lines.push(`📝 *${mrkdwnLine(memberName)} 的日報*  (${data.today})`);
  lines.push('');

  lines.push('*✅ 今日完成：*');
  if (data.completed.length > 0) {
    for (const t of data.completed.slice(0, 10)) {
      lines.push(`  • ${link(t)} ${t.title}`);
    }
  } else {
    lines.push('  _（無）_');
  }
  lines.push('');

  lines.push('*🔄 進行中：*');
  if (data.inProgress.length > 0) {
    for (const t of data.inProgress.slice(0, 10)) {
      const due = t.dueDate ? ` (截止: ${t.dueDate})` : '';
      lines.push(`  • ${link(t)} ${t.title}${due}`);
    }
  } else {
    lines.push('  _（無）_');
  }
  lines.push('');

  lines.push('*📅 即將到期（3天內）：*');
  if (data.upcoming.length > 0) {
    for (const t of data.upcoming.slice(0, 10)) {
      lines.push(`  • ⚠️ ${link(t)} ${t.title} (${t.dueDate})`);
    }
  } else {
    lines.push('  _（無）_');
  }

  if (data.overdue.length > 0) {
    lines.push('');
    lines.push('*🚨 已逾期：*');
    for (const t of data.overdue.slice(0, 10)) {
      lines.push(`  • 🔴 ${link(t)} ${t.title} (${t.dueDate})`);
    }
  }

  return lines.join('\n');
}

function buildDefaultWeeklyReport(env: Env, memberName: string, data: ReportData): string {
  const link = (t: TaskInfo) => `<${taskUrl(env, t.taskKey)}|${mrkdwnLine(t.taskKey, 40)}>`;
  const lines: string[] = [];
  const weekStart = new Date(data.today);
  weekStart.setUTCDate(weekStart.getUTCDate() - weekStart.getUTCDay());
  lines.push(
    `📊 *${mrkdwnLine(memberName)} 的週報*  (${weekStart.toISOString().split('T')[0]} ~ ${data.today})`
  );
  lines.push('');

  lines.push('*✅ 本週完成：*');
  if (data.completed.length > 0) {
    for (const t of data.completed.slice(0, 15)) {
      lines.push(`  • ${link(t)} ${t.title}`);
    }
  } else {
    lines.push('  _（無）_');
  }
  lines.push('');

  lines.push('*🔄 未完成 / 進行中：*');
  if (data.inProgress.length > 0) {
    for (const t of data.inProgress.slice(0, 15)) {
      const due = t.dueDate ? ` (截止: ${t.dueDate})` : '';
      lines.push(`  • ${link(t)} ${t.title}${due}`);
    }
  } else {
    lines.push('  _（無）_');
  }
  lines.push('');

  lines.push('*📅 下週重點：*');
  if (data.upcoming.length > 0) {
    for (const t of data.upcoming.slice(0, 15)) {
      lines.push(`  • ${link(t)} ${t.title} (${t.dueDate})`);
    }
  } else {
    lines.push('  _（無）_');
  }

  if (data.overdue.length > 0) {
    lines.push('');
    lines.push('*🚨 已逾期：*');
    for (const t of data.overdue.slice(0, 10)) {
      lines.push(`  • 🔴 ${link(t)} ${t.title} (${t.dueDate})`);
    }
  }

  return lines.join('\n');
}

function applyCustomTemplate(template: string, data: ReportData): string {
  const format = (tasks: TaskInfo[]) =>
    tasks
      .map((t) => `• ${mrkdwnLine(t.taskKey, 40)} ${t.title}${t.dueDate ? ` (${t.dueDate})` : ''}`)
      .join('\n') || '（無）';
  // The template is member text too: no mentions or links of its own.
  return mrkdwn(template, 2500)
    .replace(/\{\{completed_tasks\}\}/g, () => format(data.completed))
    .replace(/\{\{in_progress_tasks\}\}/g, () => format(data.inProgress))
    .replace(/\{\{overdue_tasks\}\}/g, () => format(data.overdue))
    .replace(/\{\{upcoming_deadlines\}\}/g, () => format(data.upcoming))
    .replace(/\{\{all_tasks\}\}/g, () => format(data.allTasks))
    .replace(/\{\{date\}\}/g, data.today)
    .replace(/\{\{task_count\}\}/g, String(data.allTasks.length))
    .replace(/\{\{completed_count\}\}/g, String(data.completed.length))
    .replace(/\{\{in_progress_count\}\}/g, String(data.inProgress.length))
    .replace(/\{\{overdue_count\}\}/g, String(data.overdue.length));
}

// ── DM / channel send helpers for the digest ──

async function digestSendDm(
  sc: SlackCtx,
  slackUserId: string,
  text: string,
  blocks: SlackBlock[]
): Promise<void> {
  const dmChannelId = await openDm(sc, slackUserId);
  if (!dmChannelId) return;
  const res = await postMessage(sc, dmChannelId, text, blocks, 'LIVO', ':clipboard:');
  if (!res.ok) console.error('[slack] digest DM error:', res.error);
}

async function digestSendChannel(
  sc: SlackCtx,
  channelSetting: string,
  text: string,
  blocks: SlackBlock[]
): Promise<void> {
  const channelId = await resolveChannelId(sc, channelSetting);
  if (!channelId) {
    console.error('[slack] digest channel not found');
    return;
  }
  const res = await postMessage(sc, channelId, text, blocks, 'LIVO', ':clipboard:');
  if (!res.ok) console.error('[slack] digest channel error:', res.error);
}

// ── Main digest entrypoint (cron) ──

export async function runSlackDigest(env: Env, _ctx: Ctx): Promise<void> {
  try {
    const now = new Date();
    // Taiwan time (UTC+8): both hour and weekday computed in TW time so a
    // weekly digest configured for e.g. Monday 07:00 fires on TW Monday.
    const nowTW = new Date(now.getTime() + 8 * 60 * 60 * 1000);
    const adjustedHour = nowTW.getUTCHours();
    const currentDay = nowTW.getUTCDay(); // 0=Sun..6=Sat

    // Fetch prefs/configs first and filter by the current hour — on the 23/24
    // hourly runs where nothing is due, skip loading the lookup tables entirely.
    const [prefsRes, cfgRes] = await Promise.all([
      env.DB
        .prepare('SELECT * FROM user_notification_preferences WHERE enabled = 1')
        .all<Record<string, unknown>>(),
      env.DB.prepare('SELECT * FROM user_report_configs WHERE enabled = 1').all<Record<string, unknown>>(),
    ]);
    const digestPrefs = (prefsRes.results || [])
      .map((r) => rowToWire(r, metaFor('user_notification_preferences')))
      .filter((pref) => {
        if (asNumber(pref.hour, -1) !== adjustedHour) return false;
        if (pref.frequency === 'weekly' && currentDay !== asNumber(pref.weekday, -1)) return false;
        return true;
      });
    const reportConfigs = (cfgRes.results || [])
      .map((r) => rowToWire(r, metaFor('user_report_configs')))
      .filter((cfg) => {
        if (asNumber(cfg.hour, -1) !== adjustedHour) return false;
        if (cfg.report_type === 'weekly' && currentDay !== asNumber(cfg.weekday, -1)) return false;
        return true;
      });

    if (digestPrefs.length === 0 && reportConfigs.length === 0) {
      console.log(`[slack] digest done: sent=0 time=${now.toISOString()}`);
      return;
    }

    // Group the due rows by workspace — each workspace resolves its own token,
    // license, and lookup maps (tenant isolation; the demo workspace never
    // sends anything).
    type WireRow = Record<string, unknown>;
    const wsOf = (row: WireRow): string =>
      typeof row.workspace_id === 'string' && row.workspace_id !== ''
        ? row.workspace_id
        : DEFAULT_WORKSPACE;
    const byWorkspace = new Map<string, { prefs: WireRow[]; configs: WireRow[] }>();
    const wsBucket = (ws: string) => {
      let b = byWorkspace.get(ws);
      if (!b) {
        b = { prefs: [], configs: [] };
        byWorkspace.set(ws, b);
      }
      return b;
    };
    for (const pref of digestPrefs) wsBucket(wsOf(pref)).prefs.push(pref);
    for (const cfg of reportConfigs) wsBucket(wsOf(cfg)).configs.push(cfg);

    let sentCount = 0;

    for (const [ws, due] of byWorkspace) {
      // Never spray outbound messages from the public demo workspace.
      if (isDemoWorkspace(env, ws)) continue;
      // License check — professional feature (per workspace)
      if (!(await checkProfessional(env, ws))) continue;
      const token = await resolveSlackToken(env, ws);
      if (!token) continue; // Slack not configured for this workspace

      const sc: SlackCtx = { token };

      // Load lookup data (workspace-scoped)
      const [statusRes, projectRes, memberRes] = await Promise.all([
        env.DB
          .prepare('SELECT id, name, is_done, is_cancelled FROM statuses WHERE workspace_id = ?')
          .bind(ws)
          .all<Record<string, unknown>>(),
        env.DB
          .prepare('SELECT id, name FROM projects WHERE workspace_id = ?')
          .bind(ws)
          .all<Record<string, unknown>>(),
        env.DB
          .prepare('SELECT id, name, email, email_identity_verified FROM members WHERE workspace_id = ?')
          .bind(ws)
          .all<Record<string, unknown>>(),
      ]);

      const statusMap = new Map<string, string>();
      const completedStatusIds: string[] = [];
      const terminalStatusIds: string[] = [];
      const reviewStatusIds: string[] = [];
      for (const raw of statusRes.results || []) {
        const s = rowToWire(raw, metaFor('statuses'));
        const id = String(s.id ?? '');
        const name = typeof s.name === 'string' ? s.name : '';
        if (!id) continue;
        statusMap.set(id, name);
        const isTerminal = s.is_done || s.is_cancelled;
        if (s.is_done && !s.is_cancelled) completedStatusIds.push(id);
        if (isTerminal) terminalStatusIds.push(id);
        // "驗收" or "Review" status for review tasks
        if (!isTerminal && (name.includes('驗收') || name.toLowerCase().includes('review'))) {
          reviewStatusIds.push(id);
        }
      }

      const projectMap = new Map<string, string>();
      for (const p of projectRes.results || []) {
        projectMap.set(String(p.id ?? ''), typeof p.name === 'string' ? p.name : '');
      }

      const memberMap = new Map<string, { name: string; email: string; email_identity_verified?: unknown }>();
      for (const m of memberRes.results || []) {
        memberMap.set(String(m.id ?? ''), {
          name: typeof m.name === 'string' ? m.name : '',
          email: typeof m.email === 'string' ? m.email : '',
          email_identity_verified: m.email_identity_verified,
        });
      }

      // ─── Part 1: Task Digest ─────────────────────────────────
      for (const pref of due.prefs) {
        // (already filtered to the current hour/weekday above)
        const userId = String(pref.user_id ?? '');
        const member = memberMap.get(userId);
        if (!member) continue;

        // Get tasks
        const includeAssigned = asBool(pref.include_assigned, true);
        const includeReview = asBool(pref.include_review, true);
        const assignedRaw = includeAssigned ? await getAssignedTasks(env, ws, userId, terminalStatusIds) : [];
        const reviewRaw = includeReview ? await getReviewTasks(env, ws, userId, reviewStatusIds) : [];
        const assigned = enrichTasks(assignedRaw, statusMap, projectMap);
        const review = enrichTasks(reviewRaw, statusMap, projectMap);

        if (assigned.length === 0 && review.length === 0) continue;

        if (await slackLinkDisabled(env, ws, userId)) continue;
        const slackUserId = memberEmailIdentityVerified(member) ? await findSlackUserId(sc, member.email) : null;
        if (!slackUserId) continue;

        const blocks = buildDigestBlocks(env, member.name, assigned, review);
        await digestSendDm(sc, slackUserId, `${member.name} 的任務摘要`, blocks);

        // Update last_sent_at (user_id is globally unique; ws predicate is hygiene)
        await env.DB.prepare(
          'UPDATE user_notification_preferences SET last_sent_at = ? WHERE user_id = ? AND workspace_id = ?'
        )
          .bind(now.toISOString(), userId, ws)
          .run();
        sentCount++;
      }

      // ─── Part 2: Auto Reports ────────────────────────────────
      for (const cfg of due.configs) {
        // (already filtered to the current hour/weekday above)
        const userId = String(cfg.user_id ?? '');
        const member = memberMap.get(userId);
        if (!member) continue;

        // Build report data based on scope (always workspace-scoped; the
        // all-tasks fall-through must not leak other tenants' tasks)
        const today = nowTW.toISOString().split('T')[0] as string;
        const threeDaysLater = new Date(nowTW.getTime() + 3 * 86400000)
          .toISOString()
          .split('T')[0] as string;
        const sevenDaysLater = new Date(nowTW.getTime() + 7 * 86400000)
          .toISOString()
          .split('T')[0] as string;

        let sql =
          'SELECT task_key, title, priority, status_id, project_id, due_date, completed_at FROM tasks WHERE workspace_id = ?';
        const binds: unknown[] = [ws];
        const scopeProjectIds = asStringArray(cfg.scope_project_ids) || [];

        if (cfg.scope === 'assigned_to_me') {
          sql += ' AND assignee_id = ?';
          binds.push(userId);
        } else if (cfg.scope === 'specific_projects' && scopeProjectIds.length > 0) {
          sql += ` AND project_id IN (${scopeProjectIds.map(() => '?').join(',')})`;
          binds.push(...scopeProjectIds);
        } else if (cfg.scope === 'my_projects') {
          // Tasks where user is assignee OR reviewer (parity with the old fn)
          sql += ' AND (assignee_id = ? OR reviewer_id = ?)';
          binds.push(userId, userId);
        }

        const allTasks = await queryTaskRows(env, sql, binds);

        // Categorize
        const completed: TaskRow[] = [];
        const inProgress: TaskRow[] = [];
        const overdue: TaskRow[] = [];
        const upcoming: TaskRow[] = [];

        for (const t of allTasks) {
          const isCompleted = t.status_id !== null && completedStatusIds.includes(t.status_id);
          if (isCompleted) {
            // Check if completed recently (daily: today, weekly: this week)
            if (t.completed_at) {
              const completedAt = Date.parse(t.completed_at);
              if (!Number.isFinite(completedAt)) continue;
              const completedDate = new Date(completedAt + 8 * 3_600_000).toISOString().slice(0, 10);
              if (cfg.report_type === 'daily' && completedDate === today) {
                completed.push(t);
              } else if (cfg.report_type === 'weekly') {
                const weekAgo = new Date(nowTW.getTime() - 7 * 86400000)
                  .toISOString()
                  .split('T')[0] as string;
                if (completedDate >= weekAgo) completed.push(t);
              }
            }
            continue;
          }

          if (t.status_id !== null && terminalStatusIds.includes(t.status_id)) continue;
          inProgress.push(t);

          if (t.due_date) {
            if (t.due_date < today) {
              overdue.push(t);
            } else {
              const limit = cfg.report_type === 'daily' ? threeDaysLater : sevenDaysLater;
              if (t.due_date <= limit) {
                upcoming.push(t);
              }
            }
          }
        }

        const reportData: ReportData = {
          today,
          completed: enrichTasks(completed, statusMap, projectMap),
          inProgress: enrichTasks(inProgress, statusMap, projectMap),
          overdue: enrichTasks(overdue, statusMap, projectMap),
          upcoming: enrichTasks(upcoming, statusMap, projectMap),
          allTasks: enrichTasks(allTasks, statusMap, projectMap),
        };

        // Build report text
        let reportText: string;
        if (cfg.template_key === 'custom' && typeof cfg.custom_template === 'string' && cfg.custom_template) {
          reportText = applyCustomTemplate(cfg.custom_template, reportData);
        } else if (cfg.report_type === 'weekly') {
          reportText = buildDefaultWeeklyReport(env, member.name, reportData);
        } else {
          reportText = buildDefaultDailyReport(env, member.name, reportData);
        }

        const blocks: SlackBlock[] = [
          { type: 'section', text: { type: 'mrkdwn', text: reportText } },
          { type: 'divider' },
        ];
        const summaryText = `${member.name} 的${cfg.report_type === 'daily' ? '日報' : '週報'}`;

        // Send
        if (cfg.send_target === 'channel' && typeof cfg.send_channel === 'string' && cfg.send_channel) {
          await digestSendChannel(sc, cfg.send_channel, summaryText, blocks);
        } else if (!await slackLinkDisabled(env, ws, userId)) {
          const slackUserId = memberEmailIdentityVerified(member) ? await findSlackUserId(sc, member.email) : null;
          if (slackUserId) {
            await digestSendDm(sc, slackUserId, summaryText, blocks);
          }
        }

        // (id is globally unique; ws predicate is hygiene)
        await env.DB.prepare('UPDATE user_report_configs SET last_sent_at = ? WHERE id = ? AND workspace_id = ?')
          .bind(now.toISOString(), String(cfg.id ?? ''), ws)
          .run();
        sentCount++;
      }
    }

    console.log(`[slack] digest done: sent=${sentCount} time=${now.toISOString()}`);
  } catch (err) {
    console.error('[slack] digest error:', err);
  }
}

// ─── Customer self-bind Slack config (admin-gated; token write-only) ────────
//
// Lets a self-host customer connect their OWN Slack workspace from the app UI
// (系統管理 → 通知) instead of editing env. The bot token is stored in the
// server-only slack_config table and NEVER returned to the client.

/** GET /api/functions/slack-config — masked status only (member JWT). */
export async function handleSlackConfigStatus(c: Context<AppContext>): Promise<Response> {
  const env = c.env;
  const ws = c.get('auth').member.workspaceId;
  // The instance-level env token only ever applies to workspace 'default'
  // (mirrors resolveSlackToken) — never report it as configured to a tenant.
  const envConfigured = ws === DEFAULT_WORKSPACE && !!env.SLACK_BOT_TOKEN;
  try {
    const row = await env.DB.prepare(
      'SELECT team_name, configured_at FROM slack_config WHERE id = ? AND bot_token IS NOT NULL LIMIT 1'
    )
      .bind(ws)
      .first<{ team_name: string | null; configured_at: string | null }>();
    if (row) {
      return c.json({ configured: true, source: 'app', team: row.team_name, configuredAt: row.configured_at });
    }
    // No app-bound token — report whether an instance-level env token exists.
    return c.json({ configured: envConfigured, source: envConfigured ? 'env' : null, team: null });
  } catch {
    return c.json({ configured: envConfigured, source: envConfigured ? 'env' : null, team: null });
  }
}

/**
 * POST /api/functions/slack-config — set/clear the customer's bot token
 * (member JWT + demoGuard). Body {token}. Empty token disconnects. A non-empty
 * token is validated via auth.test before it is stored; the resolved team name
 * is saved for display. Never echoes the token back.
 */
export async function handleSlackConfigSet(c: Context<AppContext>): Promise<Response> {
  const env = c.env;
  const auth = c.get('auth');
  const ws = auth.member.workspaceId;
  try {
    const body = (await c.req.json().catch(() => ({}))) as { token?: unknown };
    const token = (body.token ?? '').toString().trim();

    if (!token) {
      // Disconnect: clear the stored token.
      await env.DB.prepare(
        `INSERT INTO slack_config (id, bot_token, team_name, configured_at, configured_by)
         VALUES (?, NULL, NULL, NULL, NULL)
         ON CONFLICT(id) DO UPDATE SET bot_token = NULL, team_name = NULL, configured_at = NULL, configured_by = NULL`
      )
        .bind(ws)
        .run();
      return c.json({ ok: true, configured: false });
    }

    if (!token.startsWith('xoxb-')) {
      return c.json({ ok: false, error: 'invalid_token', message: 'Bot Token 應以 xoxb- 開頭' }, 400);
    }

    // Validate against Slack before persisting.
    const test = (await slackGet({ token }, 'auth.test')) as SlackApiResponse & {
      team?: string;
    };
    if (!test.ok) {
      return c.json(
        { ok: false, error: 'auth_failed', message: `Slack 驗證失敗：${test.error ?? 'unknown'}（請確認 token 正確且未被撤銷）` },
        400
      );
    }

    const teamName = test.team ?? '';
    await env.DB.prepare(
      `INSERT INTO slack_config (id, bot_token, team_name, configured_at, configured_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET bot_token = excluded.bot_token, team_name = excluded.team_name,
         configured_at = excluded.configured_at, configured_by = excluded.configured_by`
    )
      .bind(ws, token, teamName, new Date().toISOString(), auth?.member?.id ?? null)
      .run();

    return c.json({ ok: true, configured: true, team: teamName });
  } catch (e) {
    console.error('[slack-config] error:', e);
    return c.json({ ok: false, error: 'server_error', message: String(e) }, 500);
  }
}
