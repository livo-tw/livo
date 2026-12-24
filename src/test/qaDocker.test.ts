// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createQaService, qaPayloadHash } from '../../docker/volumes/functions/qa/service';
import { validateQaBackup } from '../../docker/volumes/functions/qa/restore';
import { createQaIssue, type QaIssue } from '../lib/qa/domain';
import { DEFAULT_QA_WORKFLOW } from '../lib/qa/workflow';
import { lintUpgradeMigration, makeIdempotent } from '../../scripts/release-upgrades.mjs';

vi.mock('../../docker/volumes/functions/qa/slackSync.ts', () => ({ syncQaSlackIssue: vi.fn(async () => undefined) }));

const AUTH = '11111111-1111-4111-8111-111111111111';
const settings: Record<string, string> = { SUPABASE_URL: 'http://internal.test', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'server-secret' };
const env = { get: (name: string) => settings[name] };
const context = { actor: { id: 'member-1', role: 'member' }, workspaceId: 'default', now: '2026-10-02T00:00:00.000Z',
  newId: () => 'new-id', memberIds: new Set(['member-1', 'member-2']), projectIds: new Set(['project-1']), taskIds: new Set<string>() };
const input = { projectId: 'project-1', title: 'Wallet mismatch', actual: 'Wrong amount', observedEnvironment: 'Stage' };
// Historical authorization fixtures intentionally have no QA owner; newly created reports default separately.
const fixture = () => createQaIssue({ ...input, qaOwnerId: null }, 'issue-1', context);
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(data), { status, headers });
let issue: QaIssue, enabled: unknown, active: boolean, role: string;
let receipt: Record<string, unknown> | undefined;
let rpcError: Record<string, unknown> | undefined;
let workflowSetting: unknown;
let fieldSetting: unknown;
let qaAdmin = false;
let externalAccount = false;
let requiredPasswordChange = false;
const externalProfile = { external: true, id: 'eqa-example', name: 'Example tester', qaEnabled: true,
  environments: ['Stage'], projects: [{ id: 'project-1', name: 'Allowed project' }], members: [] as unknown[] };
let externalPeople: Array<Record<string, unknown>>;
let internalDirectory: Array<Record<string, unknown>>;
let calls: { url: URL; body: any; headers: Headers; method: string }[];

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  externalPeople = [{ id: 'member-2', name: 'Example member', isActive: true }];
  internalDirectory = [{ id: 'member-1' }, { id: 'member-2' }];
  issue = fixture(); enabled = true; active = true; role = 'member'; receipt = undefined; rpcError = undefined; workflowSetting = undefined; fieldSetting = undefined; qaAdmin = false; externalAccount = false; requiredPasswordChange = false; calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const call = { url: new URL(url), body: init.body ? JSON.parse(String(init.body)) : undefined, headers: new Headers(init.headers), method: init.method || 'GET' };
    calls.push(call);
    const endpoint = call.url.pathname;
    if (endpoint === '/auth/v1/user') return json({ id: AUTH, user_metadata: { livo_password_change_required: false }, app_metadata: { livo_external_qa_password_change_required: requiredPasswordChange } });
    if (endpoint === '/rest/v1/external_qa_accounts') return json(externalAccount
      ? [{ id: externalProfile.id, name: externalProfile.name, is_active: true }] : []);
    if (endpoint === '/rest/v1/rpc/livo_qa_internal_external_people') return json({
      members: [{ id: externalProfile.id, name: externalProfile.name, isActive: true }], hasMore: false,
    });
    if (endpoint === '/rest/v1/rpc/livo_qa_external_read') {
      const { p_action: action, p_input: request } = call.body;
      if (action === 'profile') return json(externalProfile);
      if (action === 'list') return json({ issues: [issue], total: 1, hasMore: false });
      if (action === 'get' && request.id === issue.id) return json({ issue });
      if (action === 'task_references') return json({ tasks: [], hasMore: false });
      if (action === 'members') return json({ members: externalPeople, hasMore: false });
      return json({ code: 'P0002', message: 'qa_issue_not_found' }, 404);
    }
    if (endpoint === '/rest/v1/system_settings' && call.url.searchParams.get('key') === 'eq.deployment_environments') return json([]);
    if (endpoint === '/rest/v1/system_settings' && call.url.searchParams.get('key') === 'eq.qa_custom_fields') return json(fieldSetting === undefined ? [] : [{value:fieldSetting}]);
    if (endpoint === '/rest/v1/system_settings') return json(call.url.searchParams.get('key') === 'eq.qa_workflow'
      ? workflowSetting === undefined ? [] : [{ value: workflowSetting }] : [{ value: { qa: enabled } }]);
    if (endpoint === '/rest/v1/members') return json(call.url.searchParams.has('auth_id')
      ? active ? [{ id: 'member-1', role, auth_id: AUTH, is_active: true, is_qa_admin: qaAdmin }] : []
      : internalDirectory);
    if (endpoint === '/rest/v1/projects') return json([{ id: 'project-1' }]);
    if (endpoint === '/rest/v1/qa_commands') return json(receipt ? [receipt] : []);
    if (endpoint === '/rest/v1/qa_issues' && Number(call.url.searchParams.get('offset')) >= 1) return json([], 200, { 'Content-Range': '*/1' });
    if (endpoint === '/rest/v1/qa_issues') return json(call.url.searchParams.get('select')?.startsWith('workspaceId:')
      ? [{ workspaceId: issue.workspaceId, projectId: issue.projectId, observedVersion: issue.observedVersion, targets: issue.targets, runs: issue.runs }]
      : [{ data: issue }], 200, { 'Content-Range': '0-0/1' });
    if (endpoint === '/rest/v1/rpc/livo_qa_commit') return rpcError ? json(rpcError, 409) : json(call.body.p_data);
    if (endpoint === '/rest/v1/qa_uploads') return json([call.body]);
    if (endpoint.startsWith('/storage/v1/object/upload/sign/')) return json({ url: '/object/upload/sign/test?token=limited-capability' });
    if (endpoint === '/rest/v1/rpc/livo_qa_finalize_upload') return rpcError ? json(rpcError, 400) : json({ id: 'upload-1', issue_id: 'issue-1', file_name: 'proof.mp4', mime_type: 'video/mp4', size: 100, uploaded_by: 'member-1', created_at: context.now });
    if (endpoint === '/rest/v1/rpc/livo_qa_restore') return json({ validateOnly: call.body.p_validate_only, inserted: 0, skipped: 0, conflicts: [], missingAssets: [], pending: 0 });
    if (endpoint === '/rest/v1/rpc/livo_qa_save_workflow') return rpcError ? json(rpcError, 403) : json(call.body.p_workflow);
    if (endpoint === '/rest/v1/rpc/livo_qa_save_field_configuration') return rpcError ? json(rpcError, 403) : json(call.body.p_configuration);
    if (endpoint === '/rest/v1/tasks') return json([]);
    if (endpoint.startsWith('/rest/v1/qa_')) return json([], 200, { 'Content-Range': '*/0' });
    throw new Error(`Unexpected fetch: ${endpoint}`);
  }));
});
afterEach(() => vi.unstubAllGlobals());
const service = () => createQaService(env, 'actual-session');

describe('Docker external QA service boundary', () => {
  beforeEach(() => { active = false; externalAccount = true; });

  it('detects an ordinary authenticated user before QA feature gating', async () => {
    active = true; externalAccount = false; enabled = false;
    expect(await service().handle({ action: 'external_profile' })).toEqual({ external: false });
    expect(calls.some(call => call.url.pathname === '/rest/v1/external_qa_accounts')).toBe(false);
  });

  it('routes external reads and reference lookup through the scoped RPC', async () => {
    expect(await service().handle({ action: 'external_profile' })).toEqual(externalProfile);
    await service().handle({ action: 'list', input: { projectIds: ['project-1', 'project-other'] } });
    await expect(service().handle({ action: 'get', id: 'issue-other' })).rejects.toMatchObject({ code: 'qa_issue_not_found', status: 404 });
    await service().handle({ action: 'task_references', projectId: 'project-1', taskIds: ['task-1'] });
    expect(calls.some(call => call.url.pathname === '/rest/v1/qa_issues' || call.url.pathname === '/rest/v1/tasks')).toBe(false);
    expect(calls.filter(call => call.url.pathname.endsWith('/livo_qa_external_read')).map(call => call.body)).toMatchObject([
      { p_auth_id: AUTH, p_action: 'profile' },
      { p_auth_id: AUTH, p_action: 'list', p_input: { projectIds: ['project-1', 'project-other'] } },
      { p_auth_id: AUTH, p_action: 'get', p_input: { id: 'issue-other' } },
      { p_auth_id: AUTH, p_action: 'task_references', p_input: { projectId: 'project-1', taskIds: ['task-1'] } },
    ]);
  });

  it('gives ordinary QA only project-granted external candidates, and external QA the scoped roster', async () => {
    const selection = { action: 'project_people', projectId: 'project-1', offset: 100 };
    const outside = await service().handle(selection);
    expect(outside).toMatchObject({ members: [{ id: 'member-2' }], hasMore: false });
    expect(calls.find(call => call.url.pathname.endsWith('/livo_qa_external_read'))?.body).toMatchObject({
      p_auth_id: AUTH, p_action: 'members', p_input: { projectId: 'project-1', offset: 100 },
    });
    active = true; externalAccount = false;
    const internal = await service().handle(selection);
    expect(internal).toMatchObject({ members: [{ id: externalProfile.id }], hasMore: false });
    expect(calls.find(call => call.url.pathname.endsWith('/livo_qa_internal_external_people'))?.body).toMatchObject({
      p_auth_id: AUTH, p_project_id: 'project-1', p_offset: 100,
    });
  });

  it('blocks workflow and configuration actions outside external authority', async () => {
    for (const action of ['backup', 'restore', 'save_coordination', 'save_display_settings', 'save_workflow', 'save_field_configuration', 'receipt']) {
      await expect(service().handle({ action })).rejects.toMatchObject({ code: 'qa_forbidden', status: 403 });
    }
    expect(calls.some(call => call.url.pathname.startsWith('/rest/v1/rpc/'))).toBe(false);
  });

  it('requires a new password before the external account can read project data', async () => {
    requiredPasswordChange = true;
    await expect(service().handle({ action: 'external_profile' })).rejects.toMatchObject({ code: 'qa_password_change_required', status: 403 });
    await expect(service().handle({ action: 'list' })).rejects.toMatchObject({ code: 'qa_password_change_required', status: 403 });
    expect(calls.some(call => call.url.pathname.startsWith('/rest/v1/rpc/'))).toBe(false);
  });
});

describe('Docker submit QA verification', () => {
  const command = { type: 'submit_fix', summary: '', targets: [{ environment: 'Stage', component: '', build: '', required: true }] };
  const request = () => ({ action: 'command', id: issue.id, commandId: 'submit-empty-details', expectedVersion: issue.version, command });
  beforeEach(() => { issue = { ...issue, state: 'in_progress', assigneeId: 'member-1', qaOwnerId: 'member-2' }; });

  it('commits blank optional fields without inventing deployment or PASS evidence', async () => {
    const updated = await service().handle(request());
    expect(updated).toMatchObject({ state: 'verification', version: 2, fixCycle: 1, fixSummary: '', runs: [],
      targets: [{ environment: 'Stage', component: '', build: '', required: true, deployedAt: null, deployedBy: null, deploymentEvidence: '' }] });
    const commit = calls.find(call => call.url.pathname.endsWith('/rpc/livo_qa_commit'))!;
    expect(commit.body).toMatchObject({ p_auth_id: AUTH, p_kind: 'command', p_expected_version: 1, p_data: updated, p_event: { type: 'submit_fix' } });
  });

  it('replays the same committed request without starting another repair cycle', async () => {
    const submitted = request(), updated = await service().handle(submitted);
    issue = updated;
    receipt = { actor_id: 'member-1', issue_id: issue.id, payload_hash: await qaPayloadHash(submitted), response: updated };
    calls = [];
    expect(await service().handle(submitted)).toEqual(updated);
    expect(calls.some(call => call.url.pathname.endsWith('/rpc/livo_qa_commit'))).toBe(false);
  });

  it('rejects stale submissions before the database commit', async () => {
    const submitted = request(); issue = { ...issue, version: 2 };
    await expect(service().handle(submitted)).rejects.toMatchObject({ code: 'qa_version_conflict', status: 409 });
    expect(calls.some(call => call.url.pathname.endsWith('/rpc/livo_qa_commit'))).toBe(false);
  });

  it.each(['qa_invalid_environment', 'qa_invalid_date', 'qa_invalid_priority', 'qa_task_unavailable', 'qa_duplicate_unavailable', 'qa_not_deployed', 'qa_invalid_comment_attachments'])
    ('preserves actionable transaction-time rejection %s instead of reporting storage failure', async code => {
      rpcError = { code: '22023', message: code };
      await expect(service().handle(request())).rejects.toMatchObject({ code, status: 400 });
    });
});

describe('Docker QA create basic settings',()=>{
  it('includes selected owners in the active-member read and persists all settings in a single create commit',async()=>{
    const created=await service().handle({action:'create',id:'new-settings-issue',commandId:'new-settings-command',input:{...input,assigneeId:'member-2',qaOwnerId:'member-2',priority:2,dueDate:'2026-11-09'}});
    expect(created).toMatchObject({reporterId:'member-1',assigneeId:'member-2',qaOwnerId:'member-2',priority:2,dueDate:'2026-11-09',state:'new',version:1});
    const memberRead=calls.find(call=>call.url.pathname==='/rest/v1/members'&&call.url.searchParams.has('id'));
    expect(memberRead?.url.searchParams.get('id')).toBe('in.(member-1,member-2)');
    expect(memberRead?.url.searchParams.get('is_active')).toBe('eq.true');
    const commits=calls.filter(call=>call.url.pathname==='/rest/v1/rpc/livo_qa_commit');
    expect(commits).toHaveLength(1);
    expect(commits[0].body.p_event.recipients).toEqual(['member-2']);
  });
  it('rejects an unavailable selected owner before any create commit',async()=>{
    await expect(service().handle({action:'create',id:'new-settings-issue',commandId:'new-settings-command',input:{...input,qaOwnerId:'inactive-example'}})).rejects.toMatchObject({code:'qa_member_unavailable'});
    expect(calls.some(call=>call.url.pathname==='/rest/v1/rpc/livo_qa_commit')).toBe(false);
  });
});

describe('Docker QA field configuration',()=>{
  const configuration={version:1,fields:[{id:'reason',fieldName:'Reason',fieldType:'text',isRequired:true,isEnabled:true,sortOrder:0}]};
  it('uses the authenticated member capability for only scoped settings',async()=>{
    await expect(service().handle({action:'save_field_configuration',configuration,qaAdmin:true})).rejects.toMatchObject({code:'qa_forbidden'});
    qaAdmin=true;
    expect(await service().handle({action:'save_field_configuration',configuration})).toEqual(configuration);
    expect(await service().handle({action:'save_workflow',workflow:DEFAULT_QA_WORKFLOW})).toEqual(DEFAULT_QA_WORKFLOW);
    issue.reporterId='member-2';
    await expect(service().handle({action:'command',id:issue.id,commandId:'outsider-qa-manager',expectedVersion:1,command:{type:'set_state',state:'failed'}})).rejects.toMatchObject({code:'qa_forbidden'});
  });
  it('fails closed for malformed settings and validates report values before RPC',async()=>{
    fieldSetting={version:99,fields:[]};
    await expect(service().handle({action:'get_field_configuration'})).rejects.toMatchObject({code:'qa_invalid_field_configuration'});
    fieldSetting=configuration;
    await expect(service().handle({action:'create',id:'new-issue',commandId:'required-field',input})).rejects.toMatchObject({code:'qa_custom_field_required'});
    const created=await service().handle({action:'create',id:'new-issue',commandId:'valid-field',input:{...input,customFields:{reason:'Observed'}}});
    expect(created.customFields).toEqual({reason:'Observed'});
    const state=await service().handle({action:'command',id:issue.id,commandId:'state-no-fields',expectedVersion:1,command:{type:'set_state',state:'failed'}});
    expect(state.state).toBe('failed');
  });
});

describe('Docker manual QA states', () => {
  it('lets the active reporter move PASS to FAIL and across terminal states with explicit audit metadata', async () => {
    issue.state = 'verified';
    for (const state of ['failed', 'closed', 'new'] as const) {
      const before = issue;
      const next = await service().handle({ action: 'command', id: issue.id, commandId: 'manual-' + state,
        expectedVersion: issue.version, command: { type: 'set_state', state } });
      expect(next).toMatchObject({ state, targets: before.targets, runs: before.runs, fixCycle: before.fixCycle });
      const call = calls.filter(item => item.url.pathname.endsWith('/rpc/livo_qa_commit')).at(-1)!;
      expect(call.body.p_event.type).toBe('set_state');
      expect(JSON.parse(call.body.p_event.detail)).toMatchObject({ mode: 'manual', from: before.state, to: state });
      issue = next;
    }
  });
  it('rejects outsiders, feature-off and inactive sessions before committing a state change', async () => {
    const request = { action: 'command', id: issue.id, commandId: 'manual-forbidden', expectedVersion: issue.version,
      command: { type: 'set_state', state: 'failed' } };
    issue.reporterId = 'member-2';
    await expect(service().handle(request)).rejects.toMatchObject({ code: 'qa_forbidden' });
    issue.reporterId = 'member-1'; enabled = false;
    await expect(service().handle(request)).rejects.toMatchObject({ code: 'qa_disabled' });
    enabled = true; active = false;
    await expect(service().handle(request)).rejects.toBeDefined();
    expect(calls.some(call => call.url.pathname.endsWith('/rpc/livo_qa_commit'))).toBe(false);
  });
});

describe('Docker QA version suggestions', () => {
  it('reads only the selected default-workspace project and version-bearing fields', async () => {
    issue.observedVersion = 'legacy-custom';
    expect(await service().handle({ action: 'versions', projectId: 'project-1' })).toEqual(['legacy-custom']);
    const query = calls.find(c => c.url.pathname === '/rest/v1/qa_issues')!.url.searchParams;
    expect(query.get('project_id')).toBe('eq.project-1'); expect(query.get('workspace_id')).toBe('eq.default');
    expect(query.get('select')).not.toContain('*'); expect(query.get('select')).not.toContain('version:');
    expect(calls.some(c => c.method !== 'GET')).toBe(false);
  });
  it.each([{ enabled: false, active: true }, { enabled: true, active: false }])('requires active membership and the QA feature: %j', async state => {
    enabled = state.enabled; active = state.active;
    await expect(service().handle({ action: 'versions', projectId: 'project-1' })).rejects.toMatchObject({ status: 403 });
    expect(calls.some(c => c.url.pathname === '/rest/v1/qa_issues')).toBe(false);
  });
  it('rejects missing project selection rather than returning every project', async () => {
    await expect(service().handle({ action: 'versions', projectId: '' })).rejects.toMatchObject({ code: 'qa_invalid_id' });
    expect(calls.some(c => c.url.pathname === '/rest/v1/qa_issues')).toBe(false);
  });
});

describe('Docker grouped QA list', () => {
  it('uses one scoped IN filter with the same server pagination and count', async () => {
    const result = await service().handle({action:'list',input:{states:['new','triaged'],offset:20,limit:20}});
    const query = calls.find(call=>call.url.pathname==='/rest/v1/qa_issues');
    expect(query?.url.searchParams.get('workspace_id')).toBe('eq.default');
    expect(query?.url.searchParams.get('state')).toBe('in.(new,triaged)');
    expect(query?.url.searchParams.get('offset')).toBe('20');
    expect(query?.headers.get('Prefer')).toBe('count=exact');
    expect(result).toMatchObject({total:1,hasMore:false});
  });
  it.each([[],['new','new'],['new','untrusted'],['new,closed']].map(states=>({states})))('rejects unsafe or ambiguous grouped states $states',async ({states})=>{
    await expect(service().handle({action:'list',input:{states}})).rejects.toMatchObject({code:'qa_invalid_state'});
  });
  it('sends the shared filters and sort to PostgREST',async()=>{
    await service().handle({action:'list',input:{states:['new'],assigneeIds:['member-1','member-2'],priorities:[1,2],severities:['high'],sort:'dueDate',direction:'asc'}});
    const query = calls.find(call=>call.url.pathname==='/rest/v1/qa_issues')!.url.searchParams;
    expect(query.get('assignee_id')).toBe('in.(member-1,member-2)');
    expect(query.get('data->>priority')).toBe('in.(1,2)');
    expect(query.get('data->>severity')).toBe('in.(high)');
    expect(query.get('order')).toBe('data->>dueDate.asc.nullslast,updated_at.desc,id');
  });
  it('lists every bug the member fixes, verifies or reported for My QA',async()=>{
    await service().handle({action:'list',input:{mine:'involved',assigneeIds:['member-2']}});
    const query = calls.find(call=>call.url.pathname==='/rest/v1/qa_issues')!.url.searchParams;
    expect(query.get('or')).toBe('(assignee_id.eq.member-1,qa_owner_id.eq.member-1,reporter_id.eq.member-1)');
    // Other filters still narrow the result.
    expect(query.get('assignee_id')).toBe('in.(member-2)');
  });
  it('searches the short id, and lists open handoffs waiting on the member',async()=>{
    await service().handle({action:'list',input:{search:'#0000abcd'}});
    let query = calls.filter(call=>call.url.pathname==='/rest/v1/qa_issues').at(-1)!.url.searchParams;
    expect(query.get('id')).toBe('ilike.*0000abcd*'); expect(query.has('title')).toBe(false);
    await service().handle({action:'list',input:{search:'Login (Stage)'}});
    query = calls.filter(call=>call.url.pathname==='/rest/v1/qa_issues').at(-1)!.url.searchParams;
    expect(query.get('title')).toBe('ilike.*Login (Stage)*'); expect(query.has('id')).toBe(false);
    await service().handle({action:'list',input:{mine:'handoff'}});
    query = calls.filter(call=>call.url.pathname==='/rest/v1/qa_issues').at(-1)!.url.searchParams;
    expect(query.get('data->handoff->>nextOwnerId')).toBe('eq.member-1');
    expect(query.get('data->handoff->>resolvedAt')).toBe('is.null');
  });
  it('orders priority with the most important first',async()=>{
    await service().handle({action:'list',input:{sort:'priority',direction:'desc'}});
    expect(calls.find(call=>call.url.pathname==='/rest/v1/qa_issues')!.url.searchParams.get('order')).toBe('data->priority.asc,updated_at.desc,id');
  });
  it('answers an empty list without a query when a filter excludes the fixed project',async()=>{
    const result = await service().handle({action:'list',input:{projectId:'project-1',projectIds:['project-2']}});
    expect(result).toEqual({issues:[],total:0,hasMore:false});
    expect(calls.some(call=>call.url.pathname==='/rest/v1/qa_issues')).toBe(false);
  });
  it('rejects an empty or unknown filter',async()=>{
    for (const input of [{assigneeIds:[] as string[]},{priorities:[0]},{sort:'title'}])
      await expect(service().handle({action:'list',input})).rejects.toMatchObject({code:'qa_invalid_filter'});
  });
  it('rejects simultaneous singular and grouped filters',async()=>{
    await expect(service().handle({action:'list',input:{state:'new',states:['new','triaged']}})).rejects.toMatchObject({code:'qa_invalid_state'});
  });
});

describe('Docker company QA display workflow', () => {
  const workflow = () => ({ ...DEFAULT_QA_WORKFLOW, order: [...DEFAULT_QA_WORKFLOW.order].reverse(),
    labels: { ...DEFAULT_QA_WORKFLOW.labels, new: '回報', triaged: '已分流', in_progress: '修正中', verification: 'QA 檢驗', closed: '' } });
  it('lets an active member read defaults when no company configuration exists', async () => {
    expect(await service().handle({ action: 'get_workflow' })).toEqual(DEFAULT_QA_WORKFLOW);
  });
  it('reads company labels and order without changing any issue state', async () => {
    workflowSetting = workflow();
    expect(await service().handle({ action: 'get_workflow' })).toEqual(workflow());
    expect(issue.state).toBe('new'); expect(calls.some(c => c.method === 'POST')).toBe(false);
  });
  it('falls back safely when a saved legacy value is invalid', async () => {
    workflowSetting = { order: ['approved'], labels: {} };
    expect(await service().handle({ action: 'get_workflow' })).toEqual(DEFAULT_QA_WORKFLOW);
  });
  it.each(['admin', 'super_admin'])('allows %s to save through the guarded service RPC', async memberRole => {
    role = memberRole;
    expect(await service().handle({ action: 'save_workflow', workflow: workflow() })).toEqual(workflow());
    expect(calls.find(c => c.url.pathname.endsWith('livo_qa_save_workflow'))?.body).toEqual({ p_auth_id: AUTH, p_workflow: workflow() });
    expect(calls.some(c => c.url.pathname === '/rest/v1/qa_issues')).toBe(false);
  });
  it('refuses an ordinary member even if the request forges an administrator role', async () => {
    await expect(service().handle({ action: 'save_workflow', role: 'admin', workflow: workflow() }))
      .rejects.toMatchObject({ code: 'qa_forbidden', status: 403 });
    expect(calls.some(c => c.method === 'POST')).toBe(false);
  });
  it.each(['get_workflow', 'save_workflow'])('keeps %s behind the QA switch', async action => {
    enabled = false; role = 'admin';
    await expect(service().handle({ action, workflow: workflow() })).rejects.toMatchObject({ code: 'qa_disabled', status: 403 });
    expect(calls.some(c => c.method === 'POST')).toBe(false);
  });
  it.each([
    { ...workflow(), order: ['new', 'triaged', 'in_progress', 'verification', 'approved'] },
    { ...workflow(), order: ['new', 'new', 'in_progress', 'verification', 'closed'] },
    { ...workflow(), labels: { ...workflow().labels, new: '同名', closed: '同名' } },
    { ...workflow(), labels: { ...workflow().labels, new: 'x'.repeat(41) } },
  ])('rejects a new state ID, duplicate slot/name, or oversized label before RPC', async invalid => {
    role = 'admin';
    await expect(service().handle({ action: 'save_workflow', workflow: invalid })).rejects.toMatchObject({ code: 'qa_invalid_workflow' });
    expect(calls.some(c => c.method === 'POST')).toBe(false);
  });
  it.each(['member_inactive', 'qa_disabled'])('honors transaction-time rejection: %s', async reason => {
    role = 'admin'; rpcError = { code: '42501', message: reason };
    await expect(service().handle({ action: 'save_workflow', workflow: workflow() }))
      .rejects.toMatchObject({ code: reason === 'qa_disabled' ? reason : `qa_${reason}`, status: 403 });
  });
});

describe('Docker QA session and feature boundary', () => {
  it.each(['', 'anon', 'server-secret'])('does not treat %s as a member session', async token => {
    await expect(createQaService(env, token).handle({ action: 'list' })).rejects.toMatchObject({ code: 'qa_unauthorized', status: 401 });
    expect(calls).toHaveLength(0);
  });
  it('rejects a session without an active member before any QA read', async () => {
    active = false;
    await expect(service().handle({ action: 'list' })).rejects.toMatchObject({ code: 'qa_forbidden' });
    expect(calls.some(c => c.url.pathname.includes('/qa_'))).toBe(false);
  });
  it.each([false, undefined, 'true', 1])('requires the exact true feature value (%s)', async flag => {
    enabled = flag;
    await expect(service().handle({ action: 'upload_init', id: 'issue-1', fileName: 'x.mp4', size: 10, mimeType: 'video/mp4' }))
      .rejects.toMatchObject({ code: 'qa_disabled', status: 403 });
    expect(calls.some(c => c.method === 'POST')).toBe(false);
  });
  it('sends a new bug to the admins when the project has no QA coordinator, as the cloud does', async () => {
    await service().handle({ action: 'create', id: 'issue-2', commandId: 'command-admins', input });
    const members = calls.filter(c => c.url.pathname === '/rest/v1/members' && c.url.searchParams.has('or')).at(-1)!.url.searchParams;
    expect(members.get('or')).toBe('(role.in.(admin,super_admin))');
    expect(members.get('is_active')).toBe('eq.true');
    const commit = calls.find(c => c.url.pathname.endsWith('/livo_qa_commit'))!;
    // The reporter never notifies themselves.
    expect(commit.body.p_event.recipients).toEqual(['member-2']);
  });
  it('derives reporter and commit identity from the verified session, ignoring forged caller identity', async () => {
    const created = await service().handle({ action: 'create', id: 'issue-2', commandId: 'command-1', input, actorId: 'super-admin' });
    expect(created.reporterId).toBe('member-1');
    expect(created.qaOwnerId).toBe('member-1');
    const commit = calls.find(c => c.url.pathname.endsWith('/livo_qa_commit'))!;
    expect(commit.body.p_auth_id).toBe(AUTH);
    expect(commit.body.p_data.workspaceId).toBe('default');
    expect(commit.headers.get('Authorization')).toBe('Bearer server-secret');
  });
  it('requires current PASS evidence when the reporter is the default QA owner', async () => {
    issue = createQaIssue(input, 'issue-1', context);
    expect(issue.qaOwnerId).toBe('member-1');
    await expect(service().handle({ action: 'command', id: issue.id, commandId: 'default-owner-close', expectedVersion: 1,
      command: { type: 'close', resolution: 'fixed', reason: '' } })).rejects.toMatchObject({ code: 'qa_verification_required' });
    expect(calls.some(c => c.url.pathname.endsWith('/livo_qa_commit'))).toBe(false);
  });
  it('refuses a reporter closing a bug even if a forged role is supplied', async () => {
    await expect(service().handle({ action: 'command', id: issue.id, commandId: 'command-2', expectedVersion: 1,
      role: 'super_admin', command: { type: 'close', resolution: 'not_bug', reason: 'Example reason' } }))
      .rejects.toMatchObject({ code: 'qa_forbidden' });
    expect(calls.some(c => c.url.pathname.endsWith('/livo_qa_commit'))).toBe(false);
  });
});

describe('Docker QA comments', () => {
  it('accepts a comment from any active member, also on a closed bug, like the cloud server', async () => {
    issue = { ...issue, state: 'closed', reporterId: 'member-2', assigneeId: null, qaOwnerId: null };
    await service().handle({ action: 'comment', id: issue.id, commandId: 'command-comment', body: 'Still happens on Stage' });
    const commit = calls.find(c => c.url.pathname.endsWith('/livo_qa_commit'));
    expect(commit?.body).toMatchObject({ p_kind: 'comment', p_data: { body: 'Still happens on Stage', actorId: 'member-1' } });
  });
  it('refuses a comment from a former member', async () => {
    active = false;
    await expect(service().handle({ action: 'comment', id: issue.id, commandId: 'command-comment', body: 'Hi' })).rejects.toMatchObject({ code: 'qa_forbidden' });
    expect(calls.some(c => c.url.pathname.endsWith('/livo_qa_commit'))).toBe(false);
  });
});

describe('Docker QA replay and concurrency', () => {
  it('returns the original response on retry even after the issue changed', async () => {
    const request = { action: 'create', id: 'issue-1', commandId: 'command-3', input };
    const original = fixture(); issue = { ...issue, state: 'closed', version: 8 };
    receipt = { actor_id: 'member-1', issue_id: 'issue-1', payload_hash: await qaPayloadHash(request), response: original };
    expect(await service().handle(request)).toEqual(original);
    expect(calls.some(c => c.url.pathname.endsWith('/livo_qa_commit'))).toBe(false);
  });
  it('rejects command ID reuse with changed content', async () => {
    receipt = { actor_id: 'member-1', issue_id: 'issue-1', payload_hash: 'different', response: issue };
    await expect(service().handle({ action: 'comment', id: issue.id, commandId: 'command-4', body: 'edited retry' }))
      .rejects.toMatchObject({ code: 'qa_command_id_reused', status: 409 });
  });
  it('rejects stale expectedVersion before attempting a mutation', async () => {
    await expect(service().handle({ action: 'command', id: issue.id, commandId: 'command-5', expectedVersion: 2, command: { type: 'hold', reason: 'Wait' } }))
      .rejects.toMatchObject({ code: 'qa_version_conflict', status: 409 });
  });
  it('surfaces a database CAS conflict that occurred after the initial read', async () => {
    rpcError = { code: '40001', message: 'version_conflict' };
    await expect(service().handle({ action: 'command', id: issue.id, commandId: 'command-6', expectedVersion: 1, command: { type: 'hold', reason: 'Wait' } }))
      .rejects.toMatchObject({ code: 'qa_version_conflict', status: 409 });
  });
  it('hashes equivalent JSON key order consistently', async () => {
    expect(await qaPayloadHash({ a: [1, { z: 'x', b: false }], c: null })).toBe(await qaPayloadHash({ c: null, a: [1, { b: false, z: 'x' }] }));
  });
});

describe('Docker QA private evidence', () => {
  it.each([
    { fileName: '../escape.mp4', mimeType: 'video/mp4', size: 10 },
    { fileName: 'unsafe.html', mimeType: 'text/html', size: 10 },
    { fileName: 'large.mp4', mimeType: 'video/mp4', size: 200 * 1024 * 1024 + 1 },
  ])('refuses invalid uploads before creating a reservation: $fileName', async upload => {
    await expect(service().handle({ action: 'upload_init', id: issue.id, ...upload })).rejects.toMatchObject({ code: 'qa_invalid_file' });
    expect(calls.some(c => c.method === 'POST')).toBe(false);
  });
  it.each([['steps.md', 'text/markdown'], ['logs.zip', 'application/zip'], ['data.csv', 'text/csv'], ['clip.mov', 'video/quicktime']])('reserves %s with its exact type', async (fileName, mimeType) => {
    await service().handle({ action: 'upload_init', id: issue.id, fileName, mimeType, size: 10 });
    expect(calls.find(c => c.url.pathname.endsWith('/qa_uploads'))?.body).toMatchObject({ file_name: fileName, mime_type: mimeType });
  });
  it('returns only a scoped signed upload capability with a private deterministic path', async () => {
    const upload = await service().handle({ action: 'upload_init', id: issue.id, fileName: 'proof.mp4', mimeType: 'video/mp4', size: 200 * 1024 * 1024 });
    expect(upload).toMatchObject({ provider: 'supabase', bucket: 'qa-evidence', partSize: 0, token: 'limited-capability' });
    expect(upload.path).toBe(`default/${issue.id}/${upload.id}`);
    expect(JSON.stringify(upload)).not.toContain('server-secret');
  });
  it('does not accept caller metadata to bypass storage finalization', async () => {
    rpcError = { code: '22023', message: 'upload_metadata_mismatch' };
    await expect(service().handle({ action: 'upload_complete', uploadId: 'upload-1', size: 10, mimeType: 'image/png' }))
      .rejects.toMatchObject({ code: 'qa_upload_metadata_mismatch' });
    expect(calls.find(c => c.url.pathname.endsWith('/livo_qa_finalize_upload'))?.body).toEqual({ p_auth_id: AUTH, p_upload_id: 'upload-1' });
  });
});

const emptyBackup = (): Record<string, Record<string, unknown>[]> => Object.fromEntries(
  ['qa_issues', 'qa_commands', 'qa_events', 'qa_comments', 'qa_uploads', 'qa_attachments', 'qa_slack_links']
    .map((t): [string, Record<string, unknown>[]] => [t, []]));
const issueRow = (data = fixture()) => ({ id: data.id, workspace_id: 'default', project_id: data.projectId, state: data.state,
  reporter_id: data.reporterId, assignee_id: data.assigneeId, qa_owner_id: data.qaOwnerId, title: data.title, version: data.version, updated_at: data.updatedAt, data });
describe('Docker QA restore preflight', () => {
  it('accepts a valid own-workspace snapshot', () => {
    const backup = { ...emptyBackup(), qa_issues: [issueRow()] };
    expect(validateQaBackup(backup)).toBe(backup);
  });
  it('round-trips manually closed/dismissed issues and historical custom values without fabricated resolutions',()=>{
    for(const state of ['closed','dismissed'] as const){
      issue={...issue,state,closedAt:context.now,closedBy:'member-1',resolution:null,customFields:{disabled:'Historical',flag:false}};
      const backup={...emptyBackup(),qa_issues:[issueRow()]};
      expect(validateQaBackup(backup)).toBe(backup);
    }
  });
  it.each([
    () => ({ ...emptyBackup(), qa_issues: [issueRow({ ...fixture(), workspaceId: 'another' })] }),
    () => ({ ...emptyBackup(), qa_issues: [issueRow({ ...fixture(), version: 0 })] }),
    () => ({ ...emptyBackup(), qa_issues: [issueRow({ ...fixture(), targets: [null] } as unknown as QaIssue)] }),
    () => ({ ...emptyBackup(), qa_issues: [issueRow(), issueRow()] }),
    () => ({ ...emptyBackup(), qa_attachments: [{ id: 'f1', workspace_id: 'default', issue_id: 'issue-1', uploaded_by: 'member-1',
      file_name: 'x.png', mime_type: 'image/png', size: 10, created_at: context.now, storage_path: 'another/private-file' }] }),
  ])('rejects corrupted or cross-workspace JSON before the restore RPC', make => expect(() => validateQaBackup(make())).toThrow('qa_invalid_backup'));
  it('requires a superadmin for restoring even when ordinary members can report bugs', async () => {
    await expect(service().handle({ action: 'restore', tables: emptyBackup() })).rejects.toMatchObject({ code: 'qa_forbidden' });
  });
  it('defaults to validation only', async () => {
    role = 'super_admin';
    expect(await service().handle({ action: 'restore', tables: emptyBackup() })).toMatchObject({ validateOnly: true, inserted: 0 });
  });
});

describe('Docker QA upgrade contract', () => {
  const sql = fs.readFileSync(path.resolve(__dirname, '../../supabase/migrations/20261002_qa_workflow.sql'), 'utf8');
  it('passes the non-destructive idempotent release migration lint', () => expect(lintUpgradeMigration(makeIdempotent(sql))).toEqual([]));
  it('keeps client access closed and commit/finalization/restore service-only', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE public.%I FROM anon, authenticated');
    for (const fn of ['livo_qa_commit(uuid,text,text,text,integer,text,jsonb,jsonb)', 'livo_qa_finalize_upload(uuid,text)', 'livo_qa_restore(uuid,jsonb,boolean)'])
      expect(sql).toContain(`REVOKE ALL ON FUNCTION public.${fn} FROM PUBLIC,anon,authenticated`);
    expect(sql).toContain('receipt.payload_hash<>p_payload_hash');
    expect(sql).toContain("workspace_id='default' FOR UPDATE");
    expect(sql).toContain('jsonb_array_length(conflicts)=0 AND jsonb_array_length(missing_assets)=0');
    expect(sql).toContain("obj.metadata->>'size'");
    expect(sql).toContain("obj.metadata->>'mimetype'");
  });
});

describe('Docker QA workflow settings migration', () => {
  const sql = fs.readFileSync(path.resolve(__dirname, '../../supabase/migrations/20261002_qa_workflow_settings.sql'), 'utf8');
  it('is a separate non-destructive, repeatable upgrade', () => expect(lintUpgradeMigration(makeIdempotent(sql))).toEqual([]));
  it('rechecks the live role and feature gate and forbids direct authenticated writes', () => {
    expect(sql).toContain("role::text IN ('admin','super_admin')");
    expect(sql).toContain('is_active=true');
    expect(sql).toContain("pg_advisory_xact_lock(hashtext('livo-qa-feature'))");
    expect(sql).toContain('IF NOT public.livo_qa_enabled()');
    expect(sql).toContain("current_user IN ('anon','authenticated')");
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.livo_qa_save_workflow(uuid,jsonb) FROM PUBLIC,anon,authenticated');
    expect(sql).not.toMatch(/UPDATE public\.qa_issues|INSERT INTO public\.qa_issues/);
  });
});

describe('Docker formal PASS auto closure',()=>{
  it('commits the final PASS and closure metadata in one RPC, preserving its replay receipt',async()=>{
    issue={...issue,state:'verification',qaOwnerId:'member-1',assigneeId:'member-1',fixCycle:1,
      targets:[{id:'stage-target',environment:'Stage',component:'app',build:'build-A',required:true,deployedAt:context.now,deployedBy:'member-1',deploymentEvidence:''}]};
    const body={action:'command',id:issue.id,commandId:'formal-final-pass',expectedVersion:issue.version,command:{type:'record_verification',targetId:'stage-target',build:'build-A',result:'pass',note:''}};
    const first=await service().handle(body);
    expect(first).toMatchObject({state:'closed',resolution:'fixed',closedBy:'member-1',resolutionReason:''});
    expect(first.closedAt).toBe(first.updatedAt);
    const commits=calls.filter(item=>item.url.pathname.endsWith('/rpc/livo_qa_commit'));
    expect(commits).toHaveLength(1);expect(commits[0].body.p_event).toMatchObject({type:'record_verification'});
    expect(commits[0].body.p_event.detail).toContain('已自動結案');
    receipt={response:first,payload_hash:await qaPayloadHash(body),actor_id:'member-1',issue_id:issue.id};
    expect(await service().handle(body)).toEqual(first);
    expect(calls.filter(item=>item.url.pathname.endsWith('/rpc/livo_qa_commit'))).toHaveLength(1);
  });
});

it.each(['member', 'admin', 'super_admin'])('a newly assigned internal RD can read and start the bug under the existing %s rules', async currentRole => {
  role = currentRole;
  issue = { ...fixture(), reporterId: 'member-2', assigneeId: 'member-1', qaOwnerId: 'member-2' };
  expect(await service().handle({ action: 'get', id: issue.id })).toMatchObject({ issue: { assigneeId: 'member-1' } });
  expect(await service().handle({ action: 'command', id: issue.id, commandId: 'new-internal-rd-start', expectedVersion: 1,
    command: { type: 'start_fix' } })).toMatchObject({ state: 'in_progress', assigneeId: 'member-1' });
  expect(calls.some(call => call.url.pathname.endsWith('/rpc/livo_qa_external_read'))).toBe(false);
});

it('classifies project people using actual membership, including internal eqa-prefixed IDs', async () => {
  active = false; externalAccount = true;
  externalPeople = [{ id: 'eqa-internal-member', name: 'Example engineer', isActive: true },
    { id: 'eqa-example', name: 'Example tester', isActive: true }];
  internalDirectory = [{ id: 'eqa-internal-member' }];
  expect(await service().handle({ action: 'project_people', projectId: 'project-1' })).toEqual({ hasMore: false,
    members: [{ ...externalPeople[0], isExternal: false }, { ...externalPeople[1], isExternal: true }] });
  const directory = calls.filter(call => call.url.pathname === '/rest/v1/members' && call.url.searchParams.get('id')?.startsWith('in.'));
  expect(directory).toHaveLength(1); expect(directory[0].url.searchParams.get('select')).toBe('id');
});

describe('Docker QA comment attachment backup references', () => {
  const snapshot=()=>({...emptyBackup(),qa_issues:[issueRow()],qa_comments:[{id:'comment1',workspace_id:'default',issue_id:'issue-1',actor_id:'member-1',body:'',created_at:context.now}],qa_attachments:[{id:'file1',workspace_id:'default',issue_id:'issue-1',uploaded_by:'member-1',file_name:'example.png',mime_type:'image/png',size:7,storage_path:'default/issue-1/file1',created_at:context.now,comment_id:'comment1'}]});
  it('round-trips an attachment-only comment without inventing a text body',()=>{const backup=snapshot();expect(validateQaBackup(backup)).toBe(backup);expect(backup.qa_attachments[0].comment_id).toBe('comment1');expect(backup.qa_comments[0].body).toBe('');});
  it.each(['missing','wrong-issue','wrong-actor'])('rejects a broken %s association before invoking SQL restore',kind=>{const backup=snapshot();if(kind==='missing')backup.qa_attachments[0].comment_id='missing';else if(kind==='wrong-issue')backup.qa_attachments[0].issue_id='another';else backup.qa_attachments[0].uploaded_by='member-2';expect(()=>validateQaBackup(backup)).toThrow('qa_invalid_backup');});
  it('does not allow empty unlinked comments',()=>{const backup=snapshot();backup.qa_attachments=[];expect(()=>validateQaBackup(backup)).toThrow('qa_invalid_backup');});
});
