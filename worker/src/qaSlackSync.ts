import { appBaseUrl, isDemoWorkspace, type Env } from './env';
import { escapeHtml, resolveEmailConfig, sendResendEmail } from './functions/emailNotify';
import { resolveSlackToken, sendCommittedSlackDm } from './functions/slack';
import { qaSlackCard } from './qa/slack';
import { latestQaRun, type QaComment, type QaIssue } from './qa/domain';
import { QA_MEMBER_ISSUE_READ } from './qaIssueRead';
import { parseQaWorkflow } from './qa/workflow';
import { parseQaDisplaySettings } from './qa/displaySettings';
import { mrkdwnLine, slackErrorCode } from './slackNotifyCore';

export const qaSlackLink = (env: Env, issue: QaIssue) => `${appBaseUrl(env).replace(/\/$/, '')}/demo/?qa=${encodeURIComponent(issue.id)}`;
export async function getQaSlackWorkflow(env: Env, ws: string) {
  const row=await env.DB.prepare("SELECT value FROM system_settings WHERE workspace_id=? AND key='qa_workflow'").bind(ws).first<{value:string}>();
  return parseQaWorkflow(row?.value);
}
export async function getQaSlackDisplaySettings(env: Env, ws: string) {
  const row=await env.DB.prepare("SELECT value FROM system_settings WHERE workspace_id=? AND key='qa_display_settings'").bind(ws).first<{value:string}>();
  return parseQaDisplaySettings(row?.value);
}
async function qaSlackFlags(env: Env, ws: string): Promise<{ qa?: unknown; slackActions?: unknown }> {
  const row = await env.DB.prepare("SELECT value FROM system_settings WHERE workspace_id=? AND key='feature_toggles'").bind(ws).first<{value:string}>();
  try { return JSON.parse(row?.value || '{}') ?? {}; } catch { return {}; }
}
export async function qaSlackEnabled(env: Env, ws: string): Promise<boolean> {
  const flags = await qaSlackFlags(env, ws);
  return flags.qa === true && flags.slackActions === true;
}

type QaNoticeRole = 'rd' | 'qa' | 'reporter' | 'new-fallback';
type QaCommittedNotice = { memberId: string; heading: string } & (
  { assignmentRoles: ('rd' | 'qa')[]; role?: never; targetId?: never }
  | { role: QaNoticeRole; targetId?: string; assignmentRoles?: never }
);

export function qaCommittedSlackNotices(before: QaIssue | null, after: QaIssue, event: string, actorId: string, newFallback: string[] = []): QaCommittedNotice[] {
  const notices = new Map<string, QaCommittedNotice>();
  const add = (memberId: string | null, role: QaNoticeRole, heading: string, targetId?: string) => {
    if (!memberId || memberId === actorId || notices.get(memberId)?.assignmentRoles) return;
    notices.set(memberId, { memberId, role, heading, targetId });
  };
  const assign = (memberId: string | null, role: 'rd' | 'qa', heading: string) => {
    if (!memberId || memberId === actorId) return;
    const assignmentRoles = [...(notices.get(memberId)?.assignmentRoles ?? []), role];
    notices.set(memberId, { memberId, heading: assignmentRoles.length > 1 ? '你是 Bug 的負責人' : heading, assignmentRoles });
  };
  const created = event === 'create' || event === 'created';
  if (created || event === 'update_fields' || event === 'triage') {
    if (before?.assigneeId !== after.assigneeId) assign(after.assigneeId, 'rd', '你是 Bug 的修復負責人');
    if (before?.qaOwnerId !== after.qaOwnerId) assign(after.qaOwnerId, 'qa', '你是 Bug 的 QA 負責人');
  }
  if (event === 'record_deployment' && before && before.fixCycle === after.fixCycle) {
    const target = after.targets.find(item => item.required && item.deployedAt
      && before.targets.some(prior => prior.id === item.id && !prior.deployedAt));
    if (target) add(after.qaOwnerId, 'qa', 'Bug 已部署，可以驗證', target.id);
  }
  if (before?.state === after.state) return [...notices.values()];
  if (created || event === 'set_state' || event === 'triage' || event === 'start_fix' || event === 'reopen'
    || (event === 'close' && (after.state === 'closed' || after.state === 'dismissed'))
    || (event === 'record_verification' && (after.state === 'failed' || after.state === 'closed'))) {
    switch (after.state) {
      case 'new':
        if (after.qaOwnerId) add(after.qaOwnerId, 'qa', 'Bug 待處理');
        else for (const memberId of newFallback) add(memberId, 'new-fallback', 'Bug 待分流');
        break;
      case 'triaged':
        add(after.assigneeId, 'rd', 'Bug 已分流，待修復');
        add(after.qaOwnerId, 'qa', 'Bug 已分流，你是 QA 負責人');
        break;
      case 'in_progress': add(after.assigneeId, 'rd', 'Bug 狀態變更為修復中'); break;
      case 'verification': add(after.qaOwnerId, 'qa', 'Bug 狀態變更為待驗證'); break;
      case 'verified': add(after.qaOwnerId, 'qa', 'Bug 狀態標為 PASS，請確認驗證紀錄'); break;
      case 'failed': add(after.assigneeId, 'rd', event === 'record_verification' ? 'Bug 驗證未通過，待修復' : 'Bug 狀態標為 FAIL，待修復'); break;
      case 'closed': add(after.reporterId, 'reporter', 'Bug 已結案'); break;
      case 'dismissed': add(after.reporterId, 'reporter', 'Bug 已標記不處理'); break;
    }
  }
  return [...notices.values()];
}

async function currentQaNewFallback(env: Env, ws: string, projectId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(`SELECT m.id, m.id=c.coordinator_id AS coordinator
    FROM members m JOIN auth_users a ON a.id=m.auth_id AND a.banned=0
    LEFT JOIN qa_project_coordination c ON c.workspace_id=m.workspace_id AND c.id=?
    WHERE m.workspace_id=? AND m.is_active=1 AND (m.id=c.coordinator_id OR m.role IN ('admin','super_admin'))`)
    .bind(projectId, ws).all<{ id: string; coordinator: number | null }>();
  const coordinator = results.find(member => member.coordinator === 1);
  return coordinator ? [coordinator.id] : results.map(member => member.id);
}

async function qaNoticeAuthorizedEmail(env: Env, ws: string, after: QaIssue, notice: QaCommittedNotice): Promise<string | null> {
  if ((await qaSlackFlags(env, ws)).qa !== true) return null;
  const row = await env.DB.prepare(`SELECT q.data,m.email FROM qa_issues q
    JOIN projects p ON p.workspace_id=q.workspace_id AND p.id=q.project_id
    JOIN members m ON m.workspace_id=q.workspace_id AND m.id=? AND m.is_active=1 AND m.email_identity_verified=1
    JOIN auth_users a ON a.id=m.auth_id AND a.banned=0 AND a.email=m.email COLLATE NOCASE
    WHERE q.workspace_id=? AND q.id=?`).bind(notice.memberId, ws, after.id).first<{ data: string; email: string }>();
  if (!row) return null;
  const current = JSON.parse(row.data) as QaIssue;
  if (current.version < after.version || current.projectId !== after.projectId) return null;
  if (notice.assignmentRoles) {
    const assigned = notice.assignmentRoles.some(role => (role === 'rd' ? current.assigneeId : current.qaOwnerId) === notice.memberId);
    return assigned ? row.email.trim() || null : null;
  }
  if (current.state !== after.state || current.fixCycle !== after.fixCycle
    || (notice.targetId && (!current.targets.some(target => target.id === notice.targetId && target.required && target.deployedAt)
      || latestQaRun(current, notice.targetId)?.result === 'pass'))) return null;
  const owner = notice.role === 'rd' ? current.assigneeId : notice.role === 'qa' ? current.qaOwnerId : current.reporterId;
  if (notice.role === 'new-fallback') {
    if (current.qaOwnerId || !(await currentQaNewFallback(env, ws, current.projectId)).includes(notice.memberId)) return null;
  } else if (owner !== notice.memberId) return null;
  return row.email.trim() || null;
}

/** Called after committing a new QA event, never on a receipt replay, import or restore. */
export async function sendCommittedQaSlackNotice(env: Env, ws: string, before: QaIssue | null, after: QaIssue, event: string, actorId: string): Promise<void> {
  if (after.workspaceId !== ws || (before && (before.workspaceId !== ws || before.id !== after.id))) return;
  const newFallback = after.state === 'new' && before?.state !== 'new' && !after.qaOwnerId
    ? await currentQaNewFallback(env, ws, after.projectId) : [];
  const outcomes = await Promise.allSettled(qaCommittedSlackNotices(before, after, event, actorId, newFallback).map(notice => {
    const target = after.targets.find(item => item.id === notice.targetId);
    const environment = target ? '\n' + [target.environment, target.component, target.build].filter(Boolean).map(value => mrkdwnLine(value)).join(' · ') : '';
    const title = mrkdwnLine(after.title, 200), link = mrkdwnLine(qaSlackLink(env, after), 1000);
    return deliverQaPrivateNotice(env, ws, qaSlackLink(env, after), {
      memberId: notice.memberId,
      receiptId: `qa-slack-dm-v1:${JSON.stringify([ws, after.id, after.version, notice.memberId])}`,
      text: `${notice.heading} · ${title}`,
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `*${notice.heading}*\n<${link}|${title}>${environment}` } }],
      authorizedEmail: () => qaNoticeAuthorizedEmail(env, ws, after, notice),
    });
  }));
  if (outcomes.some(outcome => outcome.status === 'rejected')) throw new Error('qa_private_notice_delivery_failed');
}

/** Uses only the notice rows returned by the same successful D1 comment commit. */
export async function sendCommittedQaSlackMentions(
  env: Env, ws: string, issue: QaIssue, comment: QaComment, committedNotices: Record<string, unknown>[],
): Promise<void> {
  if (issue.workspaceId !== ws || comment.issueId !== issue.id) return;
  const recipients = new Map<string, string>();
  for (const row of committedNotices) {
    if (row.workspace_id !== ws || row.type !== 'qa_update' || row.sender_id !== comment.actorId
      || row.recipient_id === comment.actorId || typeof row.recipient_id !== 'string'
      || typeof row.id !== 'string' || typeof row.content !== 'string') continue;
    try {
      const notice = JSON.parse(row.content);
      if (notice?.kind === 'qa' && notice.issueId === issue.id && notice.commentId === comment.id
        && (notice.event === 'mention' || notice.event === 'comment') && notice.mentioned === true) {
        recipients.set(row.recipient_id, row.id);
      }
    } catch { /* unreadable data does not authorize delivery */ }
  }
  const heading = '有人在 Bug 留言中提及你';
  const title = mrkdwnLine(issue.title, 200), link = mrkdwnLine(qaSlackLink(env, issue), 1000);
  const outcomes = await Promise.allSettled([...recipients].map(([memberId, notificationId]) => deliverQaPrivateNotice(env, ws, qaSlackLink(env, issue), {
    memberId,
    receiptId: `qa-slack-mention-v1:${JSON.stringify([ws, comment.id, memberId])}`,
    text: `${heading} · ${title}`,
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `*${heading}*\n<${link}|${title}>` } }],
    authorizedEmail: async () => {
      const reader = await env.DB.prepare(`SELECT reader.email ${QA_MEMBER_ISSUE_READ}
        AND reader.id=? AND reader.email_identity_verified=1
        AND EXISTS(SELECT 1 FROM auth_users a
          WHERE a.id=reader.auth_id AND a.banned=0 AND a.email=reader.email COLLATE NOCASE)
        AND EXISTS(SELECT 1 FROM qa_comments c
          JOIN notifications n ON n.workspace_id=c.workspace_id AND n.sender_id=c.actor_id
          WHERE c.workspace_id=q.workspace_id AND c.issue_id=q.id AND c.id=? AND c.actor_id=?
            AND n.id=? AND n.type='qa_update' AND n.recipient_id=reader.id
            AND CASE WHEN json_valid(n.content) THEN json_extract(n.content,'$.mentioned')=1
              AND json_extract(n.content,'$.issueId')=q.id AND json_extract(n.content,'$.commentId')=c.id ELSE 0 END)`)
        .bind(ws, issue.id, memberId, comment.id, comment.actorId, notificationId).first<{ email: string }>();
      return reader?.email.trim() || null;
    },
  })));
  if (outcomes.some(outcome => outcome.status === 'rejected')) throw new Error('qa_private_mention_delivery_failed');
}

async function deliverQaPrivateNotice(env: Env, ws: string, issueLink: string, notice: Parameters<typeof sendCommittedSlackDm>[2]): Promise<void> {
  if (isDemoWorkspace(env, ws)) return;
  const slackResult = await sendCommittedSlackDm(env, ws, notice);
  if (slackResult !== 'unavailable' && slackResult !== 'rejected') return;
  const currentEmail = async () => {
    const preference = await env.DB.prepare('SELECT email_notify_enabled FROM user_notification_preferences WHERE workspace_id=? AND user_id=?')
      .bind(ws, notice.memberId).first<{ email_notify_enabled: number }>();
    return preference?.email_notify_enabled === 0 ? null : notice.authorizedEmail();
  };
  const email = await currentEmail();
  if (!email) return;
  const config = await resolveEmailConfig(env, ws);
  if (!config) {
    console.error('qa_email_fallback_not_configured');
    return;
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(notice.receiptId));
  const receiptId = 'qa-email-v1:' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  const claim = async (id: string) => {
    const result = await env.DB.prepare('INSERT OR IGNORE INTO qa_slack_receipts(id,workspace_id,created_at) VALUES(?,?,?)')
      .bind(id, ws, new Date().toISOString()).run();
    if (result.meta.changes === 0) return false;
    if (result.meta.changes !== 1) throw new Error('qa_email_fallback_claim_unconfirmed');
    return true;
  };
  // A definitive rejection already owns the channel claim. If no Slack call
  // was made, acquire that same claim so a concurrent execution cannot send.
  if (slackResult === 'unavailable' && !await claim(notice.receiptId)) return;
  if (!await claim(receiptId)) return;
  const subject = 'LIVO 有一則 Bug 通知';
  const html = `<p>你有一則新的 LIVO Bug 通知。請登入 LIVO 查看。</p><p><a href="${escapeHtml(issueLink)}">開啟 LIVO</a></p>`;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await currentEmail() !== email) return;
    if (await sendResendEmail(config, email, subject, html, receiptId)) return;
  }
  throw new Error('qa_email_fallback_unconfirmed');
}

export function qaSlackClient(env: Env, ws: string) {
  let token: Promise<string | undefined>;
  return async (method: string, body: Record<string, unknown>): Promise<Record<string, any>> => {
    token ??= resolveSlackToken(env, ws);
    if (!(await token)) throw new Error('qa_slack_not_configured');
    const read = ['users.info', 'chat.getPermalink', 'conversations.info', 'conversations.members'].includes(method);
    const query = new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)]));
    const response = await fetch(`https://slack.com/api/${method}${read ? '?' + query : ''}`, { method: read ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${await token}`, 'Content-Type': 'application/json; charset=utf-8' },
      ...(read ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10000) });
    const result = await response.json().catch(() => ({})) as Record<string, any>;
    if (!response.ok || !result.ok) {
      // Same server log line as the Docker slack-interact client: the method and
      // Slack's error code, never the token or message content.
      const code = slackErrorCode(result.error);
      console.error(`slack_api_error method=${method.replace(/[^\w.]/g, '').slice(0, 60)} error=${code}`);
      throw Object.assign(new Error('qa_slack_unavailable'), { slackError: code });
    }
    return result;
  };
}
export async function syncQaSlackIssue(env: Env, ws: string, issue: QaIssue): Promise<void> {
  if (!await qaSlackEnabled(env, ws)) return;
  const links = await env.DB.prepare('SELECT team_id,channel_id,card_ts FROM qa_slack_links WHERE workspace_id=? AND issue_id=? LIMIT 100').bind(ws, issue.id).all<{team_id:string;channel_id:string;card_ts:string}>();
  if (!links.results.length) return;
  const slack = qaSlackClient(env, ws), auth = await slack('auth.test', {});
  const cards=links.results.filter(link => link.team_id === auth.team_id && link.card_ts);
  // A slower revision can finish after a newer chat.update. Re-read after delivery
  // and repair that stale write; bounded so a very busy issue cannot hold a Worker forever.
  for(let attempt=0;attempt<3;attempt++){
    if(!await qaSlackEnabled(env,ws))return;
    const row=await env.DB.prepare('SELECT data FROM qa_issues WHERE workspace_id=? AND id=?').bind(ws,issue.id).first<{data:string}>();
    if(!row)return;const current=JSON.parse(row.data) as QaIssue;
    const workflow=await getQaSlackWorkflow(env,ws), display=await getQaSlackDisplaySettings(env,ws);
    await Promise.all(cards.map(link=>slack('chat.update',{channel:link.channel_id,ts:link.card_ts,text:`Bug · ${current.title}`,blocks:qaSlackCard(current,qaSlackLink(env,current),workflow,display)})));
    const latest=await env.DB.prepare('SELECT version FROM qa_issues WHERE workspace_id=? AND id=?').bind(ws,issue.id).first<{version:number}>();
    if(!latest||latest.version===current.version)return;
  }
  console.error('qa_slack_card_changed_during_sync');
}
