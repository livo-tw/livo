import { createTaskUnfurlActions } from './task-unfurl-backend.ts';
import { configuredSlackGroupDmIds } from './slackTaskUnfurl.ts';
import { createKnowledgeWorkData } from './knowledge-work-backend.ts';
import { createWorkData, executeSlackWorkCommand } from './work-backend.ts';
import { createReleaseData } from './release-backend.ts';
import { commentRecipients, convertMrkdwn, enabled, matchEmail, NO_ACCOUNT, NO_PROJECT, NO_STATUS, option, projectOptionGroups, requiresWebCreate, SLACK_LINK_DISABLED, taskOption, UNAVAILABLE, type Row } from './core.ts';
import { createApprovalData, executeSlackApprovalCommand } from './approval-backend.ts';
import { sourceOf, type Actions } from './handler.ts';
import { createWorkspaceData, WORKSPACE_ERRORS } from './workspace-backend.ts';
import { createKnowledgeData } from './knowledge-workspace.ts';
import { createTaskContextData } from './task-context.ts';
import { createPlanningData } from './planning-backend.ts';
import { TaskPlanningError } from './planning-core.ts';
import { KNOWLEDGE_SEARCH_SIZE, normalizeKnowledgeSearch } from './knowledge.ts';
export function fail(message: string): never {
  // Both mean no LIVO account acts for this Slack user; a queued event from them is dropped, not retried.
  throw Object.assign(new Error(message), { name: 'ActionError', ...(message === NO_ACCOUNT || message === SLACK_LINK_DISABLED ? { code: 'no_account' } : {}) });
}
export interface Environment { get(name: string): string | undefined }
const encoder = new TextEncoder();
export async function constantTimeSecret(actual: string, expected: string) {
  const hashes = await Promise.all([actual, expected].map(s => crypto.subtle.digest('SHA-256', encoder.encode(s))));
  const [a, b] = hashes.map(h => new Uint8Array(h));
  let diff = 0; for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return expected.length >= 32 && diff === 0;
}
export async function sign(secret: string, data: string) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(data)));
}
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
export async function memberJwt(secret: string, member: Row, binding: Row, source: Row = {}) {
  if (!secret || !member.auth_id || !binding.id || !binding.platform_team_id || !binding.platform_user_id) fail(NO_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const content = [{ alg: 'HS256', typ: 'JWT' }, { sub: member.auth_id, role: 'authenticated', aud: 'authenticated',
    email: member.email, iat: now, exp: now + 120, livo_slack_binding: binding.id, livo_slack_team: binding.platform_team_id, livo_slack_user: binding.platform_user_id, livo_slack_source: { channel: source.echoExistingMessage === false ? '' : source.channel || '', thread: source.thread || '' } }]
    .map(value => base64(encoder.encode(JSON.stringify(value)))).join('.');
  return `${content}.${base64(await sign(secret, content))}`;
}
export class Database {
  constructor(public env: Environment, public jwt = env.get('SUPABASE_SERVICE_ROLE_KEY') || '') {}
  async request(path: string, method = 'GET', body?: unknown, query: Row = {}, prefer = 'return=representation,resolution=merge-duplicates'): Promise<any> {
    const base = this.env.get('SUPABASE_URL');
    const res = await fetch(`${base}${path}?${new URLSearchParams(query)}`, { method,
      headers: { apikey: this.env.get('SUPABASE_ANON_KEY') || '', Authorization: `Bearer ${this.jwt}`,
        'Content-Type': 'application/json', Prefer: prefer },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      const error = await res.json().catch(() => ({}));
      // Only translate stable application error keys; never expose raw SQL,
      // database details, or arbitrary upstream error messages to Slack.
      if (path === '/rest/v1/rpc/livo_slack_update' && typeof error?.message === 'string' && Object.prototype.hasOwnProperty.call(WORKSPACE_ERRORS, error.message))
        fail(WORKSPACE_ERRORS[error.message]);
      if (/^\/rest\/v1\/rpc\/livo_set_task_(deadline|reminder)$/.test(path) && typeof error?.message==='string' && /^planning_(forbidden|unavailable|conflict|invalid_input|invalid_date|invalid_kind|date_required|invalid_reason|reason_required|invalid_pause)$/.test(error.message)) throw new TaskPlanningError(error.message);
      throw Object.assign(new Error('Database operation failed'), { name: 'DatabaseError' });
    }
    return res.status === 204 ? null : res.json();
  }
  rows(table: string, query: Row = {}) { return this.request(`/rest/v1/${table}`, 'GET', undefined, query) as Promise<Row[]>; }
  write(table: string, body: unknown, query: Row = {}, method = 'POST') { return this.request(`/rest/v1/${table}`, method, body, query); }
  async setting(key: string) { return (await this.rows('system_settings', { select: 'value', key: `eq.${key}`, limit: '1' }))[0]?.value; }
}
/**
 * A manual (admin) Slack mapping is trusted only while the member who made it is
 * an active super_admin: the rule kb_slack_search applies, used for every Slack
 * action and delivery. Legacy mappings without an issuer, or made by a plain
 * admin, count as unbound until an owner maps the account again.
 */
export async function trustedAdminBinding(db: Database, binding: Row | undefined): Promise<boolean> {
  const issuer = binding?.verified_by_member_id;
  if (binding?.is_verified !== true || binding.reconfirm_required === true || binding.verified_by !== 'admin' || typeof issuer !== 'string' || !/^[\w-]{1,200}$/.test(issuer)) return false;
  const rows = await db.rows('members', { select: 'id,role,is_active', id: `eq.${issuer}`, role: 'eq.super_admin', is_active: 'eq.true', limit: '1' });
  return rows.length === 1 && rows[0].id === issuer && rows[0].role === 'super_admin' && rows[0].is_active === true;
}
/**
 * Server log line for a failed Slack call: the method, Slack's error code, a
 * missing scope and Slack's block validation pointers. Never the token, the
 * request body or user text.
 */
export function slackFailureLog(method: string, code: string, result: Row = {}): string {
  const clean = (value: unknown, max: number) => String(value ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, max);
  const needed = typeof result.needed === 'string' ? ` needed=${clean(result.needed, 200)}` : '';
  const messages = Array.isArray(result.response_metadata?.messages)
    ? result.response_metadata.messages.slice(0, 3).map((message: unknown) => clean(message, 200)).filter(Boolean) : [];
  return `slack_api_error method=${clean(method, 60)} error=${code}${needed}${messages.length ? ` detail=${JSON.stringify(messages)}` : ''}`;
}
const slackFailure = (code: string) => Object.assign(new Error('Slack operation failed'), { name: 'SlackApiError', slackError: code });
/** Slack Web API calls with the bot token from slack_config (or SLACK_BOT_TOKEN). */
export function slackClient(env: Environment, admin = new Database(env), readerToken?: string) {
  let tokenPromise: Promise<string> | undefined;
  const token = () => tokenPromise ??= (async () => {
    if (readerToken) return readerToken;
    const row = (await admin.rows('slack_config', { select: 'bot_token', id: 'eq.singleton' }))[0];
    return row?.bot_token || env.get('SLACK_BOT_TOKEN') || fail('請管理員先連接 Slack Bot');
  })();
  return async (method: string, body: Row): Promise<Row> => {
    const read = ['users.info', 'users.list', 'chat.getPermalink', 'conversations.info', 'conversations.members'].includes(method);
    const authorization = `Bearer ${await token()}`;
    let res: Response, result: Row;
    try {
      res = await fetch(`https://slack.com/api/${method}${read ? '?' + new URLSearchParams(body) : ''}`, { method: read ? 'GET' : 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json; charset=utf-8' },
        ...(read ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(12000) });
      result = await res.json().catch(() => ({}));
    } catch (error) {
      const code = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable';
      console.error(slackFailureLog(method, code));
      throw slackFailure(code);
    }
    if (!res.ok || !result.ok) {
      const code = typeof result.error === 'string' && /^[a-z_]{1,60}$/.test(result.error) ? result.error : `http_${res.status}`;
      console.error(slackFailureLog(method, code, result));
      throw slackFailure(code);
    }
    return result;
  };
}
export function createActions(env: Environment, background: (work: Promise<unknown>) => void): Actions {
  const admin = new Database(env);
  const slack = slackClient(env, admin);
  const memberDb = (actor: Row) => {
    if (!actor.jwt) fail(NO_ACCOUNT);
    return new Database(env, actor.jwt);
  };
  const getTask = async (actor: Row, id: string, byKey = false) => {
    const rows = await memberDb(actor).rows('tasks', {
      select: '*', [byKey ? 'task_key' : 'id']: `eq.${id}`, limit: byKey ? '2' : '1',
    });
    if (rows.length > 1) fail('找到多張相同卡號的卡片，請從搜尋結果依專案選擇。');
    return rows[0];
  };
  const resolveActor = async (p: Row, allowBinding: boolean) => {
      const user = p.user_id || p.user?.id, team = p.team_id || p.team?.id;
      if (!user || !team) fail(NO_ACCOUNT);
      const auth = await slack('auth.test', {});
      if (auth.team_id !== team) fail(NO_ACCOUNT);
      const info = (await slack('users.info', { user, include_locale: true })).user;
      if (!info || info.deleted || info.is_bot || info.is_restricted || info.is_ultra_restricted || (info.team_id && info.team_id !== team)) fail(NO_ACCOUNT);
      let binding = (await admin.rows('external_account_bindings', { select: '*', platform: 'eq.slack',
        platform_user_id: `eq.${user}`, platform_team_id: `eq.${team}`, limit: '1' }))[0];
      if (binding?.reconfirm_required === true) fail(NO_ACCOUNT);
      let member: Row | undefined;
      if (binding?.is_verified && binding.verified_by === 'admin') {
        // An untrusted manual mapping is no mapping: the Slack email must prove
        // identity again, otherwise an owner has to map the account again.
        if (!(await trustedAdminBinding(admin, binding))) binding = { ...binding, is_verified: false };
      }
      if (binding?.is_verified && binding.verified_by === 'admin') {
        // An owner assigned this Slack user to a member whose LIVO email differs.
        // Only the server writes verified_by (livo_guard_slack_binding).
        member = (await admin.rows('members', { select: '*', id: `eq.${binding.member_id}`, limit: '1' }))[0];
      } else {
        const email = info.profile?.email;
        if (typeof email !== 'string' || !email.trim()) fail(NO_ACCOUNT);
        const pattern = email.replace(/[\\%_]/g, (c: string) => '\\' + c);
        const candidates = await admin.rows('members', { select: '*', email: `ilike.${pattern}`, limit: '2' });
        member = matchEmail(candidates, email);
        // Old installations allowed members to edit their own binding rows. A
        // preexisting verified flag is never proof of Slack identity by itself.
        if (binding?.is_verified && binding.member_id !== member?.id) fail(NO_ACCOUNT);
      }
      if (!member || member.is_active !== true || !member.auth_id) fail(NO_ACCOUNT);
      const authUser = await admin.request(`/auth/v1/admin/users/${encodeURIComponent(member.auth_id)}`);
      if (authUser.deleted_at || (authUser.banned_until && Date.parse(authUser.banned_until) > Date.now())) fail(NO_ACCOUNT);
      // The member unlinked Slack in My settings: do not act for them, and do not bind the account again.
      if ((await admin.rows('slack_link_preferences', { select: 'member_id', member_id: `eq.${member.id}`, linking_disabled: 'eq.true', limit: '1' })).length) fail(SLACK_LINK_DISABLED);
      if (!binding?.is_verified) {
        if (!allowBinding) fail(NO_ACCOUNT);
        binding = (await admin.write('external_account_bindings', { member_id: member.id, platform: 'slack',
          platform_user_id: user, platform_team_id: team, display_name: info.profile?.display_name || info.real_name || member.name,
          is_verified: true, verified_by: 'email' }, { on_conflict: 'platform,platform_user_id,platform_team_id' }))[0];
      }
      if(binding.platform_team_id!==team || binding.platform_user_id!==user) fail(NO_ACCOUNT);
      return { ...member, timezone: info.tz || 'Asia/Taipei', binding_id: binding.id, team, slack_user: user, locale: info.locale || 'zh-TW',
        binding_verified_by: binding.verified_by, binding_verified_by_member_id: binding.verified_by_member_id,
        jwt: await memberJwt(env.get('JWT_SECRET') || '', member, binding, sourceOf(p)) };
  };
  const actions: Actions = {
    enabled: async () => enabled(await admin.setting('feature_toggles')),
    flags: async () => {
      const value = await admin.setting('feature_toggles');
      return { approvals: !!value && typeof value === 'object' && value.approvals === true };
    },
    heartbeat: async connected => { await admin.write('system_settings', { key: 'slack_socket_status',
      value: { connected, at: new Date().toISOString() }, updated_at: new Date().toISOString() }, { on_conflict: 'key' }); },
    actor: p => resolveActor(p, true),
    catalog: async actor => {
      const db = memberDb(actor);
      const [projects, statuses, required] = await Promise.all([
        db.rows('projects', { select: 'id,name', is_archived: 'eq.false', order: 'name', limit: '1' }),
        db.rows('statuses', { select: 'id,name', order: 'sort_order,id', limit: '1' }), db.setting('required_fields'),
      ]);
      if (!projects.length) fail(NO_PROJECT);
      if (!statuses.length) fail(NO_STATUS);
      if (requiresWebCreate(required || {}))
        fail('團隊設有額外必填欄位，請在 LIVO 網頁建立卡片');
      return { projects, statuses, required };
    },
    search: async (actor, field, text) => {
      const db = memberDb(actor), query = text.replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 100);
      const filter = query ? `*${query}*` : '*';
      if (field === 'task') return (await db.rows('tasks', { select: 'id,task_key,title',
        or: `(task_key.ilike.${filter},title.ilike.${filter})`, order: 'task_key', limit: '20' })).map(taskOption);
      if (field === 'project') {
        const [projects, lines] = await Promise.all([
          db.rows('projects', { select: 'id,name,line_id', name: `ilike.${filter}`, is_archived: 'eq.false', order: 'name,id', limit: '100' }),
          db.rows('product_lines', { select: 'id,name,sort_order', order: 'sort_order,id', limit: '100' }),
        ]);
        return projectOptionGroups(projects, lines, actor.locale);
      }
      const tables: Record<string, string> = { assignee: 'members', reviewer: 'members', status: 'statuses' };
      const table = tables[field];
      if (!table) return [];
      return (await db.rows(table, { select: 'id,name', name: `ilike.${filter}`, limit: '20',
        order: field === 'status' ? 'sort_order,id' : 'name',
        ...(['assignee', 'reviewer'].includes(field) ? { is_active: 'eq.true' } : {}) })).map(r => option(r.id, r.name));
    },
    workspace: createWorkspaceData(memberDb),
    knowledgeWork: createKnowledgeWorkData(env),
    releases: createReleaseData(env, memberDb),
    knowledge: createKnowledgeData(memberDb, env.get('APP_BASE_URL') || ''),
    taskContext: createTaskContextData(memberDb),
    approvals: createApprovalData(memberDb, (actor, command) => executeSlackApprovalCommand(env, actor, command)),
    planning: createPlanningData(memberDb),
    work: createWorkData(memberDb,(actor,command)=>executeSlackWorkCommand(env,actor,command)),
    task: getTask,
    mapped: async (actor, channel, ts) => {
      if (!channel || !ts) return;
      const mapping = (await admin.rows('slack_thread_mappings', { select: 'task_id', slack_team_id: `eq.${actor.team}`,
        slack_channel_id: `eq.${channel}`, slack_thread_ts: `eq.${ts}`, limit: '1' }))[0];
      return mapping && getTask(actor, mapping.task_id);
    },
    slack,
    reply: async (p, text, thread = false) => {
      const channel = p.channel_id || p.channel?.id, user = p.user_id || p.user?.id;
      if (!user) return;
      if (thread && channel) {
        try { await slack('chat.postMessage', { channel, thread_ts: p.thread || p.message?.thread_ts || p.message?.ts,
          text, unfurl_links: false, unfurl_media: false }); return; } catch { /* Fall back to a private receipt. */ }
      }
      if (channel) {
        try { await slack('chat.postEphemeral', { channel, user, text }); return; } catch { /* Bot may not be in channel. */ }
      }
      const dm = await slack('conversations.open', { users: user });
      await slack('chat.postMessage', { channel: dm.channel.id, text, unfurl_links: false });
    },
    commit: async (actor, kind, fields, requestId, source) => {
      if (!(await actions.enabled())) fail('LIVO 的 Slack 功能目前未啟用，請洽管理員');
      if (kind === 'create') await actions.catalog(actor);
      else if (!(await getTask(actor, fields.task_id))) fail(UNAVAILABLE);
      const raw = String(kind === 'create' ? fields.description || '' : fields.text || '');
      const mentions: Record<string, { id?: string; name: string }> = {};
      for (const id of [...new Set(raw.match(/<@[A-Z0-9]+>/g) || [])].slice(0, 40)) {
        const user = id.slice(2, -1);
        const binding = (await admin.rows('external_account_bindings', { select: 'member_id,display_name', platform: 'eq.slack',
          platform_team_id: `eq.${actor.team}`, platform_user_id: `eq.${user}`, is_verified: 'eq.true', limit: '1' }))[0];
        const member = binding && (await memberDb(actor).rows('members', { select: 'id,name', id: `eq.${binding.member_id}`, is_active: 'eq.true', limit: '1' }))[0];
        if (member) mentions[user] = { id: member.id, name: member.name };
        else {
          const info: Row = await slack('users.info', { user }).catch(() => ({}));
          mentions[user] = { name: info.user?.profile?.display_name || info.user?.real_name || 'Slack user' };
        }
      }
      const converted = convertMrkdwn(raw, mentions);
      if (kind === 'comment' && !converted.plain) fail('留言不可為空白');
      return memberDb(actor).request('/rest/v1/rpc/livo_slack_commit', 'POST', { p_request_id: requestId,
        p_kind: kind, p_fields: { ...fields, content: converted.html, preview: converted.plain.slice(0, 200), mentioned_ids: converted.mentionedIds },
        p_source: { channel: source.channel || '', thread: source.thread || '', team: actor.team } });
    },
    deliver: async (actor, result, source) => {
      const task = result.task, isComment = result.kind === 'comment';
      const targets = isComment ? commentRecipients(task, actor.id, result.mentioned_ids || []) : [];
      const members = targets.length ? await memberDb(actor).rows('members', { select: 'id,name,email', is_active: 'eq.true',
        id: `in.(${targets.map(t => t.id).join(',')})` }) : [];
      // slack-notify escapes every text field and recomputes the recipients from
      // the stored task plus these server-resolved mentions.
      const payload = { type: isComment ? 'comment_added' : 'task_created', taskId: task.id, taskKey: task.task_key,
        taskTitle: task.title, priority: task.priority, actorId: actor.id, actorName: actor.name,
        commentId: isComment ? result.comment_id : undefined,
        sourceChannelId: isComment && source.echoExistingMessage !== false ? source.channel : undefined,
        dmTargets: members.map(m => ({ email: m.email, name: m.name, reason: targets.find(t => t.id === m.id)?.type === 'mention' ? '你被 @提及' : '你的任務有新留言' })) };
      // 20260714_notify_dispatch.sql already sends signed webhooks on task/comment
      // writes and emails on notification inserts. Do not dispatch them twice.
      await admin.request('/functions/v1/slack-notify', 'POST', payload);
    },
    background,
    link: task => `${(env.get('APP_BASE_URL') || '').replace(/\/$/, '')}/?task=${encodeURIComponent(task.task_key)}`,
  };
  actions.knowledgeSearch = {
    enabled: actions.enabled,
    actor: actions.actor,
    search: async (actor, input) => {
      const query = normalizeKnowledgeSearch(input);
      // The invoker RPC checks the live binding certificate as well as page RLS.
      const result = await memberDb(actor).request('/rest/v1/rpc/kb_slack_search', 'POST', {
        p_query: query.text, p_page: query.page, p_category: query.category,
      });
      return { pages: result.pages.slice(0, KNOWLEDGE_SEARCH_SIZE), hasMore: result.hasMore === true, page: query.page };
    },
    link: page => `${(env.get('APP_BASE_URL') || '').replace(/\/$/, '')}/?kb=${encodeURIComponent(page.id)}`,
    slack, background,
  };
  actions.taskUnfurl = createTaskUnfurlActions(env.get('APP_BASE_URL') || '', actions, memberDb, () => admin.setting('slack_delivery'));
  const channels = configuredSlackGroupDmIds(
    env.get('SLACK_MPIM_PREVIEW_CHANNEL_IDS'), env.get('SLACK_MPIM_PREVIEW_CHANNEL_ID'),
  );
  if (channels.size > 0) {
    const readerToken = env.get('SLACK_MPIM_READER_TOKEN')?.trim();
    const reader = readerToken ? slackClient(env, admin, readerToken) : slack;
    actions.taskUnfurl.groupDm = channelId => {
      if (!channels.has(channelId)) return;
      return {
        channelId,
        slack: (method, body) => {
          if (method === 'auth.test' ||
            (['conversations.info', 'conversations.members'].includes(method) && body.channel === channelId)) {
            return reader(method, body);
          }
          throw new Error('slack_group_read_forbidden');
        },
        actor: async payload => {
          try { return await resolveActor(payload, false); }
          catch (error) {
            if (error instanceof Error && error.name === 'ActionError') return;
            throw error;
          }
        },
      };
    };
  }
  return actions;
}
