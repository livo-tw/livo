import { randomUUID } from '@/lib/generateId';
import { applyQaCommand, createQaIssue, qaEventDetail, type QaCommand, type QaContext, type QaCreateInput, type QaDetail } from './domain';

/** Sales demo only. Build the examples with the same transitions a visitor can perform. */
export function createDemoQaBoard(): Map<string, QaDetail> {
  const tester = 'm-017', developer = 'm-008';
  const now = Date.now();
  const context: QaContext = {
    workspaceId: 'default', actor: { id: tester, role: 'member', qaAdmin: true },
    memberIds: new Set([tester, developer]), projectIds: new Set(['proj-mall', 'proj-pay']),
    taskIds: new Set(), newId: randomUUID, now: new Date(now - 3 * 86400000).toISOString(),
  };

  function report(id: string, input: QaCreateInput): QaDetail {
    const issue = createQaIssue({
      assigneeId: developer, qaOwnerId: tester, severity: 'medium', observedVersion: '1.4.0', ...input,
    }, id, context);
    return {
      issue, comments: [], attachments: [],
      events: [{ id: randomUUID(), issueId: id, actorId: tester, type: 'created',
        detail: qaEventDetail(issue, 'created'), createdAt: issue.createdAt, version: issue.version }],
    };
  }

  function record(detail: QaDetail, hoursAgo: number, command: QaCommand) {
    const ctx = { ...context, actor: { id: developer, role: 'member' }, now: new Date(now - hoursAgo * 3600000).toISOString() };
    const before = detail.issue;
    detail.issue = applyQaCommand(before, command, ctx);
    detail.events.push({ id: randomUUID(), issueId: before.id, actorId: developer, type: command.type,
      detail: qaEventDetail(detail.issue, command.type, before), createdAt: ctx.now, version: detail.issue.version });
  }

  const cart = report('30a5f80c-5cc2-41cf-8700-f7897083d001', {
    projectId: 'proj-mall', title: '手機購物車更新數量後，小計仍顯示舊金額', observedEnvironment: 'QA',
    steps: '在手機版購物車將同一件商品的數量從 1 調成 2。', expected: '小計立即隨數量更新。', actual: '重新整理後才顯示正確小計。',
  });
  const order = report('6c548a32-b894-42e3-8b16-ff3ad968d002', {
    projectId: 'proj-mall', title: '訂單清單切換分頁後遺失日期篩選', observedEnvironment: 'Stage',
    steps: '選擇最近七天的訂單，再開啟下一頁。', expected: '保留原先的日期篩選。', actual: '下一頁顯示全部日期的訂單。',
  });
  record(order, 8, { type: 'start_fix' });

  const payment = report('918623b4-7540-4b2a-bbb4-f288041bd003', {
    projectId: 'proj-pay', title: '付款結果頁重新整理後重複顯示成功提示', observedEnvironment: 'Stage',
    steps: '完成模擬付款，在結果頁重新整理。', expected: '同一筆付款只顯示一次成功提示。', actual: '成功提示出現兩次。',
    severity: 'high', priority: 2,
  });
  record(payment, 24, { type: 'submit_fix', summary: '同一筆付款完成事件只顯示一次提示。',
    targets: [{ environment: 'Stage', component: '付款結果頁', build: '1.4.1', required: true }] });
  record(payment, 2, { type: 'record_deployment', targetId: payment.issue.targets[0].id, build: '1.4.1', evidence: '示範環境已更新至 1.4.1，可重新整理付款結果頁驗證。' });

  return new Map([cart, order, payment].map(detail => [detail.issue.id, detail]));
}
