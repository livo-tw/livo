import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useAuthState } from '@/context/hooks/useAuthState';
import { supabase } from '@/integrations/supabase/client';
import { createApprovalCommandRunner, type ApprovalIntent } from '@/lib/approvalCommands';
import { actionQueries, requestQueries, type ApprovalRequest } from '@/lib/approvalQueries';
import type { User } from '@/types';

vi.mock('@/lib/demoMode', () => ({ IS_DEMO_PRO: true }));
vi.mock('@/integrations/supabase/client', async () => ({
  supabase: (await import('@/integrations/supabase/mockClient')).createMockClient(),
  USING_MOCK_BACKEND: true,
}));

it('uses the selected demo identity for submission, review and decision history', async () => {
  const members: User[] = [];
  const { result } = renderHook(() => useAuthState(members, false));
  const select = (memberId: string) => act(() => result.current.setCurrentMemberId(memberId));
  const run = createApprovalCommandRunner(supabase);
  const { data: pending } = await requestQueries.fetchPending(supabase);
  const example = (pending as ApprovalRequest[]).find(request => request.task_id === 'demo-task-room-reconnect')!;
  expect(example).toMatchObject({requested_by: 'm-008', status: 'pending'});

  select('m-008');
  expect((await supabase.auth.getSession()).data.session?.user.id).toBe('auth-m-001');
  expect((await supabase.functions.invoke('knowledge-restore-check')).error).toMatchObject({message: 'knowledge_forbidden'});
  for (const operation of ['approve', 'return', 'reject'] as const) {
    await expect(run({operation, requestId: example.id, expectedVersion: 1, expectedStep: 1, comment: null}))
      .rejects.toThrow('approval_self_decision_forbidden');
  }
  select('m-002');
  expect((await supabase.functions.invoke('knowledge-restore-check')).data).toMatchObject({available: expect.any(Boolean)});
  const decision = await run({operation: 'approve', requestId: example.id, expectedVersion: 1, expectedStep: 1, comment: 'Reviewed'});
  expect(decision.task).toMatchObject({status_id: 's5', current_approval_id: null});
  expect((await actionQueries.fetchByRequest(supabase, example.id)).data)
    .toMatchObject([{action: 'approve', action_by: 'm-002', comment: 'Reviewed'}]);

  const next = await run({operation: 'submit', taskId: example.task_id, toStatusId: 's6', expectedRuleId: null,
    enableRequirement: false, expected: {statusId: 's5', requiresApproval: true, currentApprovalId: null, approvalStatus: null}});
  expect(next.request?.requested_by).toBe('m-002');
  const review: ApprovalIntent = {operation: 'reject', requestId: next.request!.id, expectedVersion: 1, expectedStep: 1, comment: null};
  await expect(run(review)).rejects.toThrow('approval_self_decision_forbidden');
  select('m-001');
  expect((await run(review)).request?.status).toBe('rejected');
  const history = (await requestQueries.fetchByTask(supabase, example.task_id)).data as ApprovalRequest[];
  expect(history.map(request => request.status).sort()).toEqual(['approved', 'rejected']);
  await supabase.auth.signOut();
  expect((await supabase.auth.getSession()).data.session).toBeNull();
  expect((await supabase.functions.invoke('knowledge-restore-check')).error).toMatchObject({message: 'knowledge_forbidden'});
});
