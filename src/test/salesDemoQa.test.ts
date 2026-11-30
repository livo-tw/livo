import { afterEach, expect, it, vi } from 'vitest';
import type { QaContext } from '@/lib/qa/domain';
import { FEATURE_TOGGLES } from '@/lib/featureToggles';
import { parseDeploymentQueueSettings } from '@/lib/deploymentQueue';

afterEach(() => { vi.doUnmock('@/lib/demoMode'); vi.resetModules(); });

async function loadDemo(salesDemo: boolean) {
  vi.doMock('@/lib/demoMode', () => ({ IS_DEMO_PRO: salesDemo }));
  const { createMockClient } = await import('@/integrations/supabase/mockClient');
  const { createQaClient, qaId } = await import('@/lib/qa/client');
  const db = createMockClient();
  const settings = await db.from('system_settings').select('value').eq('key', 'feature_toggles').single();
  const qaAdmin = await db.from('members').select('*').eq('id', 'm-017').single();
  const projects = await db.from('projects').select('id');
  const members = await db.from('members').select('id');
  const qaEnabled = (settings.data as { value: { qa: boolean } }).value.qa;
  const profile = qaAdmin.data as { id: string; role: string; is_qa_admin: boolean };
  const context: QaContext = {
    workspaceId: 'default', actor: { id: profile.id, role: profile.role, qaAdmin: profile.is_qa_admin },
    now: new Date().toISOString(), newId: qaId, taskIds: new Set(),
    projectIds: new Set((projects.data as { id: string }[]).map(row => row.id)),
    memberIds: new Set((members.data as { id: string }[]).map(row => row.id)),
  };
  const client = createQaClient({ enabled: () => qaEnabled, context: () => context, mock: true });
  return { client, context, qaEnabled, db, featureSettings: settings.data };
}

it('opens all registered sales demo features and connects the deployment queue to sample tasks', async () => {
  const { db, featureSettings } = await loadDemo(true);
  expect(featureSettings).toEqual({ value: Object.fromEntries(FEATURE_TOGGLES.map(({ key }) => [key, true])) });
  const queueRow = await db.from('system_settings').select('value').eq('key', 'deployment_queue').single();
  const queue = parseDeploymentQueueSettings((queueRow.data as { value: unknown }).value);
  expect(queue?.enabled).toBe(true);
  const tasks = await db.from('tasks').select('id', { head: true, count: 'exact' }).in('status_id', queue!.taskStatusIds);
  expect(tasks.count).toBeGreaterThan(0);
});

it('gives the demo QA administrator a populated board and a deployed fix to verify', async () => {
  const { client, context, qaEnabled } = await loadDemo(true);
  expect(qaEnabled).toBe(true);
  expect(context.actor).toMatchObject({ role: 'member', qaAdmin: true });
  const { issues } = await client.list({ mine: 'testing' });
  expect(issues.map(issue => issue.state).sort()).toEqual(['in_progress', 'new', 'verification']);
  for (const issue of issues) {
    expect(context.projectIds.has(issue.projectId)).toBe(true);
    expect(context.memberIds.has(issue.assigneeId!)).toBe(true);
  }
  const ready = issues.find(issue => issue.state === 'verification')!;
  const target = ready.targets[0];
  const finished = await client.command(ready, {
    type: 'record_verification', targetId: target.id, build: target.build, result: 'pass', note: 'Verified',
  });
  expect(finished).toMatchObject({ state: 'closed', resolution: 'fixed', closedBy: context.actor.id });
  const detail = await client.get(ready.id);
  expect(detail.events.map(event => event.type)).toEqual(['created', 'submit_fix', 'record_deployment', 'record_verification']);
  const display = await client.getDisplaySettings();
  await expect(client.saveDisplaySettings(display)).rejects.toThrow('qa_forbidden');
});

it('reserves the showcase feature and QA administrator grant for sales demo mode', async () => {
  const { client, context, qaEnabled, db, featureSettings } = await loadDemo(false);
  expect(featureSettings).toEqual({ value: { approvals: true, qa: false } });
  const queue = await db.from('system_settings').select('value').eq('key', 'deployment_queue').maybeSingle();
  expect(queue.data).toBeNull();
  expect(qaEnabled).toBe(false);
  expect(context.actor.qaAdmin).toBe(false);
  await expect(client.list({})).rejects.toThrow('qa_disabled');
});
