// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createQaIssue, type QaComment, type QaIssue, type QaState, type QaTarget } from '@/lib/qa/domain';

const mocks = vi.hoisted(() => ({ send: vi.fn(), config: vi.fn(), sendEmail: vi.fn() }));
vi.mock('../../worker/src/functions/slack', () => ({ sendCommittedSlackDm: mocks.send }));
vi.mock('../../worker/src/functions/emailNotify', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  resolveEmailConfig: mocks.config,
  sendResendEmail: mocks.sendEmail,
}));
// The Worker owns its Cloudflare types, independently from the DOM app typecheck.
const WORKER_QA_SLACK = '../../worker/src/qaSlackSync';
const { qaCommittedSlackNotices, sendCommittedQaSlackMentions, sendCommittedQaSlackNotice } = await import(/* @vite-ignore */ WORKER_QA_SLACK) as {
  qaCommittedSlackNotices: (before: QaIssue | null, issue: QaIssue, event: string, actor: string, fallback?: string[]) => { memberId: string; heading: string }[];
  sendCommittedQaSlackMentions: (env: unknown, workspace: string, issue: QaIssue, comment: QaComment, notices: Record<string, unknown>[]) => Promise<void>;
  sendCommittedQaSlackNotice: (env: unknown, workspace: string, before: QaIssue, issue: QaIssue, event: string, actor: string) => Promise<void>;
};

const base = createQaIssue({ projectId: 'p1', title: 'Example Bug', actual: 'Unexpected', observedEnvironment: 'Stage' }, 'qa1', {
  actor: { id: 'reporter', role: 'member' }, workspaceId: 'workspace1', now: '2026-12-07T01:00:00.000Z', newId: () => 'fixture-id',
  memberIds: new Set(['reporter', 'rd', 'qa']), projectIds: new Set(['p1']), taskIds: new Set(),
});
const issue = { ...base, assigneeId: 'rd', qaOwnerId: 'qa' };
const targets: QaTarget[] = [
  { id: 'target1', environment: 'Stage', component: 'Web', build: '1', required: true, deployedAt: null, deployedBy: null, deploymentEvidence: '' },
  { id: 'target2', environment: 'Prod', component: 'Web', build: '1', required: false, deployedAt: null, deployedBy: null, deploymentEvidence: '' },
];
const ids = (notices: ReturnType<typeof qaCommittedSlackNotices>) => notices.map(notice => notice.memberId);
function noticeEnv(recipient: string, current: () => QaIssue, qaEnabled = () => true) {
  return { APP_BASE_URL: 'https://example.com', DB: { prepare: (sql: string) => ({ bind: (...params: unknown[]) => ({
    first: async () => {
      if (sql.includes('system_settings')) return { value: JSON.stringify({ qa: qaEnabled() }) };
      expect(sql).toContain('a.banned=0');
      expect(sql).toContain('m.email_identity_verified=1');
      expect(params).toEqual([recipient, 'workspace1', 'qa1']);
      return { data: JSON.stringify(current()), email: 'member@example.com' };
    },
  }) }) } };
}

beforeEach(() => vi.clearAllMocks());

it('uses one receipt per committed mention and still requires live issue and comment access', async () => {
  const comment = { id: 'comment-1', issueId: issue.id, actorId: 'author', body: '@QA', createdAt: issue.updatedAt };
  const row = (recipient: string, event: string, mentioned: boolean, commentId = comment.id) => ({
    workspace_id: issue.workspaceId, recipient_id: recipient, sender_id: comment.actorId, type: 'qa_update',
    id: `notice-${recipient}`,
    content: JSON.stringify({ kind: 'qa', issueId: issue.id, commentId, event, mentioned }),
  });
  let canRead = true;
  const env = { APP_BASE_URL: 'https://example.com', DB: { prepare: (sql: string) => ({ bind: (...params: unknown[]) => ({
    first: async () => {
      expect(sql).toContain('FROM qa_comments c');
      expect(sql).toContain('reader.email_identity_verified=1');
      expect(sql).toContain('a.banned=0');
      const recipient = params[2];
      expect(params).toEqual(['workspace1', 'qa1', recipient, 'comment-1', 'author', `notice-${recipient}`]);
      return canRead ? { email: 'member@example.com' } : null;
    },
  }) }) } };
  mocks.send.mockImplementation(async (_env, _workspace, notice) => {
    expect(notice.receiptId).toContain(JSON.stringify(['workspace1', 'comment-1', notice.memberId]));
    expect(notice.text).toContain('提及你');
    canRead = true;
    expect(await notice.authorizedEmail()).toBe('member@example.com');
    canRead = false;
    expect(await notice.authorizedEmail()).toBeNull();
  });
  try {
    await sendCommittedQaSlackMentions(env, 'workspace1', issue, comment, [
      row('qa', 'comment', true), row('qa', 'comment', true), row('tagged', 'mention', true),
      row('unmentioned', 'comment', false), row('author', 'mention', true), row('wrong-comment', 'mention', true, 'other'),
      { ...row('other-workspace', 'mention', true), workspace_id: 'workspace2' },
    ]);
    expect(mocks.send.mock.calls.map(call => call[2].memberId)).toEqual(['qa', 'tagged']);
  } finally {
    mocks.send.mockReset();
  }
});

describe('Cloud QA Email fallback', () => {
  const updated = { ...issue, state: 'triaged' as const, version: 2 };
  const before = { ...issue, assigneeId: 'previous-rd' };
  const config = { apiKey: 'fixture-only', fromAddress: 'livo@example.com', source: 'app' };

  function fallbackEnv(emailEnabled: boolean) {
    const base = noticeEnv('rd', () => updated);
    const claims = new Set<string>();
    return { ...base, DB: { prepare: (sql: string) => {
      if (sql.includes('user_notification_preferences')) return { bind: () => ({
        first: async () => ({ email_notify_enabled: emailEnabled ? 1 : 0 }),
      }) };
      if (sql.includes('INSERT OR IGNORE INTO qa_slack_receipts')) return { bind: (id: string) => ({
        run: async () => {
          const before = claims.size;
          claims.add(id);
          return { meta: { changes: claims.size - before } };
        },
      }) };
      return base.DB.prepare(sql);
    } } };
  }

  it('sends one private Email when Slack is unavailable, retrying with the same key and body', async () => {
    const env = fallbackEnv(true);
    mocks.send.mockResolvedValueOnce('unavailable').mockResolvedValueOnce('unavailable');
    mocks.config.mockResolvedValue(config);
    mocks.sendEmail.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await sendCommittedQaSlackNotice(env, 'workspace1', before, updated, 'triage', 'qa');
    await sendCommittedQaSlackNotice(env, 'workspace1', before, updated, 'triage', 'qa');
    expect(mocks.sendEmail).toHaveBeenCalledTimes(2);
    expect(mocks.sendEmail.mock.calls[0]).toEqual(mocks.sendEmail.mock.calls[1]);
    expect(mocks.sendEmail).toHaveBeenCalledWith(config, 'member@example.com', 'LIVO 有一則 Bug 通知',
      expect.stringContaining('https://example.com/demo/?qa=qa1'), expect.stringMatching(/^qa-email-v1:[a-f0-9]{64}$/));
    expect(mocks.sendEmail.mock.calls[0][3]).not.toContain(updated.title);
  });

  it('falls back after a definitive Slack rejection and honors the Email preference', async () => {
    mocks.send.mockResolvedValueOnce('rejected').mockResolvedValueOnce('rejected');
    mocks.config.mockResolvedValue(config);
    mocks.sendEmail.mockResolvedValueOnce(true);
    await sendCommittedQaSlackNotice(fallbackEnv(false), 'workspace1', before, updated, 'triage', 'qa');
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    await sendCommittedQaSlackNotice(fallbackEnv(true), 'workspace1', before, updated, 'triage', 'qa');
    expect(mocks.sendEmail).toHaveBeenCalledOnce();
  });

  it('does not Email after a Slack success or an unknown, possibly posted result', async () => {
    mocks.send.mockResolvedValueOnce('sent').mockRejectedValueOnce(new Error('slack_delivery_unconfirmed'));
    await sendCommittedQaSlackNotice(fallbackEnv(true), 'workspace1', before, updated, 'triage', 'qa');
    await expect(sendCommittedQaSlackNotice(fallbackEnv(true), 'workspace1', before, updated, 'triage', 'qa')).rejects.toThrow();
    expect(mocks.config).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });
});

describe('Cloud QA committed Slack routing', () => {
  it.each<[QaState, string[]]>([
    ['new', ['qa']], ['triaged', ['rd', 'qa']], ['in_progress', ['rd']], ['verification', ['qa']],
    ['verified', ['qa']], ['failed', ['rd']], ['closed', ['reporter']], ['dismissed', ['reporter']],
  ])('routes manual %s to its owners', (state, recipients) => {
    const before = { ...issue, state: state === 'verification' ? 'in_progress' as const : 'verification' as const };
    const notices = qaCommittedSlackNotices(before, { ...issue, state }, 'set_state', 'operator');
    expect(ids(notices)).toEqual(recipients);
    if (state === 'verification') expect(notices[0].heading).not.toContain('已部署');
  });

  it('deduplicates changed owners, excludes the actor and falls back only for an unclaimed new Bug', () => {
    const newIssue = { ...issue, assigneeId: 'rd', qaOwnerId: 'rd' };
    expect(ids(qaCommittedSlackNotices(null, newIssue, 'create', 'reporter', ['admin']))).toEqual(['rd']);
    expect(ids(qaCommittedSlackNotices(null, newIssue, 'create', 'rd', ['admin']))).toEqual([]);
    expect(ids(qaCommittedSlackNotices(null, { ...issue, qaOwnerId: null }, 'create', 'reporter', ['coordinator']))).toEqual(['rd', 'coordinator']);
    expect(ids(qaCommittedSlackNotices(issue, { ...issue, assigneeId: 'new-rd' }, 'update_fields', 'operator'))).toEqual(['new-rd']);
    expect(qaCommittedSlackNotices(issue, issue, 'set_state', 'operator')).toEqual([]);
    expect(qaCommittedSlackNotices(issue, issue, 'comment', 'operator')).toEqual([]);
  });

  it('routes the deployed required target and only actionable or terminal verification transitions', () => {
    const pending = { ...issue, state: 'verification' as const, targets, fixCycle: 1 };
    const deployed = { ...pending, targets: [{ ...targets[0], deployedAt: '2026-12-07T02:00:00.000Z' }, targets[1]] };
    const optional = { ...pending, targets: [targets[0], { ...targets[1], deployedAt: '2026-12-07T02:00:00.000Z' }] };
    expect(qaCommittedSlackNotices(issue, pending, 'submit_fix', 'rd')).toEqual([]);
    expect(qaCommittedSlackNotices(pending, deployed, 'record_deployment', 'rd')).toEqual([expect.objectContaining({ memberId: 'qa', targetId: 'target1' })]);
    expect(qaCommittedSlackNotices(deployed, deployed, 'record_deployment', 'rd')).toEqual([]);
    expect(qaCommittedSlackNotices(pending, optional, 'record_deployment', 'rd')).toEqual([]);
    expect(qaCommittedSlackNotices(deployed, deployed, 'record_verification', 'qa')).toEqual([]);
    expect(ids(qaCommittedSlackNotices(deployed, { ...deployed, state: 'failed' }, 'record_verification', 'qa'))).toEqual(['rd']);
    expect(ids(qaCommittedSlackNotices(deployed, { ...deployed, state: 'closed' }, 'record_verification', 'qa'))).toEqual(['reporter']);
  });

  it('exposes an email only while the committed state, current owner and QA read remain valid', async () => {
    const after = { ...issue, state: 'failed' as const, version: 2 };
    let current = after;
    let enabled = true;
    const env = noticeEnv('rd', () => current, () => enabled);
    mocks.send.mockImplementationOnce(async (_env, _workspace, notice) => {
      expect(await notice.authorizedEmail()).toBe('member@example.com');
      current = { ...current, assigneeId: 'replacement' };
      expect(await notice.authorizedEmail()).toBeNull();
      current = after;
      enabled = false;
      expect(await notice.authorizedEmail()).toBeNull();
    });
    await sendCommittedQaSlackNotice(env, 'workspace1', { ...issue, state: 'verification' }, after, 'record_verification', 'qa');
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('preserves an assignment notice through a newer state and repair cycle while the recipient remains assigned', async () => {
    const before = { ...issue, assigneeId: 'previous-rd' };
    const after = { ...issue, state: 'triaged' as const, version: 2 };
    let current: QaIssue = { ...after, state: 'verification', fixCycle: 2, version: 3 };
    mocks.send.mockImplementationOnce(async (_env, _workspace, notice) => {
      expect(notice.text).toContain('修復負責人');
      expect(await notice.authorizedEmail()).toBe('member@example.com');
      current = { ...current, assigneeId: 'replacement' };
      expect(await notice.authorizedEmail()).toBeNull();
    });
    await sendCommittedQaSlackNotice(noticeEnv('rd', () => current), 'workspace1', before, after, 'triage', 'qa');
    expect(mocks.send).toHaveBeenCalledOnce();
  });

  it('drops a deployment handoff once that target has a current-cycle PASS', async () => {
    const before = { ...issue, state: 'verification' as const, fixCycle: 1, targets: [targets[0], { ...targets[1], required: true }] };
    const after = { ...before, version: 2, targets: [{ ...before.targets[0], deployedAt: '2026-12-07T02:00:00.000Z' }, before.targets[1]] };
    let current: QaIssue = after;
    mocks.send.mockImplementationOnce(async (_env, _workspace, notice) => {
      expect(await notice.authorizedEmail()).toBe('member@example.com');
      current = { ...after, version: 3, runs: [{
        id: 'run1', sequence: 1, fixCycle: 1, targetId: 'target1', environment: 'Stage', component: 'Web', build: '1',
        result: 'pass', note: '', testerId: 'qa', createdAt: '2026-12-07T03:00:00.000Z',
      }] };
      expect(await notice.authorizedEmail()).toBeNull();
    });
    await sendCommittedQaSlackNotice(noticeEnv('qa', () => current), 'workspace1', before, after, 'record_deployment', 'rd');
    expect(mocks.send).toHaveBeenCalledOnce();
  });
});
