import { parseDeploymentEnvironments } from './environments.ts';
import { applyQaCommand, canQaComment, canQaDelete, createQaIssue, normalizeQaListFilters, qaEventDetail, qaIdSearch, qaNotificationRecipients, QaError, qaCommentAttachmentIds, qaCommentMentionIds, qaEventAttachmentIds, QA_MAX_FILE_BYTES, QA_STATES,
  type QaAttachment, type QaCommand, type QaContext, type QaCreateInput, type QaIssue,
  type QaListInput, type QaListResult, type QaPersonProfile } from './domain.ts';
import { validateQaBackup } from './restore.ts';
import { syncQaSlackIssue } from './slackSync.ts';
import { parseQaWorkflow, validateQaWorkflow } from './workflow.ts';
import { parseQaManualStateVisibility, validateQaManualStateVisibility } from './manualStateVisibility.ts';
import { parseQaDisplaySettings, validateQaDisplaySettings } from './displaySettings.ts';
import { canManageQaConfiguration, parseQaFieldConfiguration, validateQaFieldConfiguration } from './fields.ts';
import { qaVersionSuggestions } from './versions.ts';
import { isDeploymentQueueOperator } from './deploymentQueue.ts';
import { qaNotificationReferences } from './notificationText.ts';
import { loadQaNotificationPeople } from './notificationPeople.ts';

export interface QaEnvironment { get(name: string): string | undefined }
type Row = Record<string, any>;
const WORKSPACE = 'default';
const BUCKET = 'qa-evidence';
const EXTERNAL_QA_ACTIONS = new Set([
  'versions', 'get_coordination', 'deployment_permission', 'my_coordination', 'members', 'project_people',
  'get_display_settings', 'get_manual_state_visibility', 'get_workflow', 'get_field_configuration',
  'external_notifications', 'external_notification_read',
  'list', 'get', 'create', 'command', 'comment', 'delete', 'upload_init', 'upload_complete', 'download', 'task_references',
]);
export const QA_BACKUP_TABLES = ['qa_issues', 'qa_commands', 'qa_events', 'qa_comments', 'qa_uploads', 'qa_attachments', 'qa_slack_links','qa_project_coordination','qa_coordination_commands'] as const;
const MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'application/pdf', 'text/plain']);
const fail = (code: string, status = 400): never => { throw new QaError(code, status); };
const object = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : fail('qa_invalid_request');
const id = (v: unknown): string => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(v) ? v : fail('qa_invalid_id');
const notificationId = (v: unknown): string => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v) ? v : fail('qa_invalid_id');
const commandId = (v: unknown): string => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_:-]{7,199}$/.test(v) ? v : fail('qa_invalid_command_id');
const text = (v: unknown, max: number): string => typeof v === 'string' && v.trim() && v.length <= max && !v.includes('\0') ? v.trim() : fail('qa_invalid_text');
const now = () => new Date().toISOString();
const storagePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');
const canonical = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical((v as Row)[k])}`).join(',')}}`
    : JSON.stringify(v);
export async function qaPayloadHash(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}
function databaseError(body: Row, status: number): never {
  const message = String(body.message || '');
  const fieldCode = message.match(/qa_(?:invalid_(?:field_configuration|custom_fields|custom_field_value)|custom_field_(?:required|unavailable)|field_identity_immutable|forbidden)/)?.[0];
  if (fieldCode) return fail(fieldCode, body.code === '42501' ? 403 : 400);
  const known = ['qa_notification_not_found', 'qa_invalid_comment_attachments', 'qa_invalid_event_attachments', 'qa_attachment_not_found', 'qa_invalid_display_settings', 'qa_disabled', 'qa_invalid_workflow', 'member_inactive', 'invalid_command', 'command_id_reused', 'issue_exists', 'issue_not_found',
    'version_conflict', 'invalid_issue', 'upload_not_found', 'upload_expired', 'upload_incomplete', 'upload_metadata_mismatch', 'qa_upload_unavailable', 'restore_conflict','qa_forbidden','qa_project_unavailable','qa_member_unavailable','qa_version_conflict','qa_command_id_reused','qa_invalid_request',
    'qa_invalid_environment','qa_invalid_date','qa_invalid_priority','qa_task_unavailable','qa_duplicate_unavailable','qa_not_deployed'];
  const code = known.find(code => message.includes(code));
  if (code) fail(code.startsWith('qa_') ? code : `qa_${code}`, ['42501'].includes(body.code) ? 403
    : ['40001', 'PT409', '23505'].includes(body.code) ? 409 : body.code === 'P0002' ? 404 : 400);
  return fail('qa_storage_unavailable', status >= 500 ? 503 : 400);
}

class Store {
  constructor(private env: QaEnvironment) {}
  async raw(path: string, method = 'GET', body?: unknown, query: Row = {}, headers: Record<string, string> = {}, timeout = 20000) {
    const response = await fetch(`${this.env.get('SUPABASE_URL')}${path}?${new URLSearchParams(query)}`, { method,
      headers: { apikey: this.env.get('SUPABASE_ANON_KEY') || '', Authorization: `Bearer ${this.env.get('SUPABASE_SERVICE_ROLE_KEY') || ''}`,
        'Content-Type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeout) });
    if (!response.ok) databaseError(await response.json().catch(() => ({})), response.status);
    return response;
  }
  async request(path: string, method = 'GET', body?: unknown, query: Row = {}) {
    const response = await this.raw(path, method, body, query, { Prefer: 'return=representation' });
    return response.status === 204 ? null : response.json();
  }
  rows(table: string, query: Row = {}): Promise<Row[]> { return this.request(`/rest/v1/${table}`, 'GET', undefined, query); }
  qaRows(table: string, query: Row = {}): Promise<Row[]> { return this.rows(table, { workspace_id: `eq.${WORKSPACE}`, ...query }); }
  rpc(name: string, body: unknown) { return this.request(`/rest/v1/rpc/${name}`, 'POST', body); }
  // PostgREST may return fewer rows than requested even before the final
  // page. Use its exact total and advance by the actual response size.
  async page(table: string, filters: Row, start = 0, requested?: number) {
    const rows: Row[] = [];
    const seen = new Set<string>();
    let total: number | undefined;
    do {
      const offset = start + rows.length;
      const limit = requested === undefined ? 500 : requested - rows.length;
      const response = await this.raw('/rest/v1/' + table, 'GET', undefined,
        { select: '*', order: 'id', ...filters, offset, limit }, { Prefer: 'count=exact' });
      const page = await response.json();
      const range = response.headers.get('Content-Range');
      const count = range?.split('/')[1];
      if (!Array.isArray(page) || page.length > limit || !count || !/^\d+$/.test(count) ||
        !Number.isSafeInteger(Number(count)) || (total !== undefined && total !== Number(count)))
        return fail('qa_storage_unavailable', 503);
      total = Number(count);
      if (requested === undefined && total > 100000) return fail('qa_backup_too_large');
      if ((!page.length && offset < total) || (page.length && (offset + page.length > total ||
        range !== `${offset}-${offset + page.length - 1}/${total}`))) return fail('qa_storage_unavailable', 503);
      for (const row of page) {
        const key = row.id ?? row.data?.id;
        if (typeof key === 'string') {
          if (seen.has(key)) return fail('qa_storage_unavailable', 503);
          seen.add(key);
        }
        rows.push(row);
      }
    } while (start + rows.length < total && (requested === undefined || rows.length < requested));
    return { rows, total };
  }
  async all(table: string, filters: Row = {}) {
    return (await this.page(table, { ...filters, workspace_id: `eq.${WORKSPACE}` })).rows;
  }
}

export function attachment(row: Row): QaAttachment {
  return { id: row.id, issueId: row.issue_id, fileName: row.file_name, mimeType: row.mime_type,
    size: Number(row.size), uploadedBy: row.uploaded_by, createdAt: row.created_at, commentId: row.comment_id ?? null,
    ...(row.event_id ? { eventId: row.event_id } : {}) };
}

/** Reusable by the HTTP handler and by Slack's verified short-lived member JWT.
 * The caller supplies only a session token, never a trusted actor ID or role. */
export function createQaService(env: QaEnvironment, sessionToken: string) {
  const db = new Store(env);
  async function authenticate(profileOnly: boolean): Promise<Row & { authId: string; external: boolean }> {
    if (!sessionToken || sessionToken === env.get('SUPABASE_SERVICE_ROLE_KEY') || sessionToken === env.get('SUPABASE_ANON_KEY')) fail('qa_unauthorized', 401);
    const response = await fetch(`${env.get('SUPABASE_URL')}/auth/v1/user`, { headers: {
      apikey: env.get('SUPABASE_ANON_KEY') || '', Authorization: `Bearer ${sessionToken}` }, signal: AbortSignal.timeout(10000) });
    if (!response.ok) fail('qa_unauthorized', 401);
    const user = await response.json();
    if (typeof user.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(user.id)) fail('qa_unauthorized', 401);
    const [members, settings] = await Promise.all([
      db.rows('members', { select: 'id,role,auth_id,is_active,is_qa_admin', auth_id: `eq.${user.id}`, limit: 2 }),
      db.rows('system_settings', { select: 'value', key: 'eq.feature_toggles', limit: 1 }),
    ]);
    if (members.length > 1 || (members.length === 1 && members[0].is_active !== true)) fail('qa_forbidden', 403);
    const external = members.length === 0;
    const account = external
      ? (await db.rows('external_qa_accounts', { select: 'id,name,is_active', auth_id: 'eq.' + user.id, limit: 1 }))[0]
      : members[0];
    if (!account || account.is_active !== true) fail('qa_forbidden', 403);
    if (external && user.app_metadata?.livo_external_qa_password_change_required !== false) fail('qa_password_change_required', 403);
    if (!profileOnly && settings[0]?.value?.qa !== true) fail('qa_disabled', 403);
    let slackIdentity = null;
    let slackSource = null;
    // Parse claims only after GoTrue has authenticated the complete token.
    try {
      const segment=sessionToken.split('.')[1];
      if(segment){const encoded=segment.replace(/-/g,'+').replace(/_/g,'/');
        const claims=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded.padEnd(Math.ceil(encoded.length/4)*4,'=')),c=>c.charCodeAt(0))));
        if(Object.keys(claims).some(key=>key.startsWith('livo_slack_'))){
          if(claims.sub!==user.id||!['livo_slack_binding','livo_slack_team','livo_slack_user'].every(key=>typeof claims[key]==='string'))fail('qa_forbidden',403);
          slackIdentity={bindingId:claims.livo_slack_binding,teamId:claims.livo_slack_team,userId:claims.livo_slack_user};
          if(typeof claims.livo_slack_source?.channel==='string' && /^[CDG][A-Z0-9]+$/.test(claims.livo_slack_source.channel))
            slackSource={channel:claims.livo_slack_source.channel};
        }
      }
    }catch{fail('qa_forbidden',403);}
    if (external && slackIdentity) fail('qa_forbidden', 403);
    if(slackIdentity)await db.rpc('livo_qa_live_actor',{p_auth_id:user.id,p_identity:slackIdentity});
    return { ...account, authId: user.id, external, role: external ? 'member' : account.role,
      qaAdmin: !external && account.is_qa_admin === true, slackIdentity, slackSource };
  }
  const externalRead = (actor: Row, action: string, input: Row = {}) => db.rpc('livo_qa_external_read', {
    p_auth_id: actor.authId, p_action: action, p_input: input,
  });
  const displayProfile = (person: Row, isExternal: boolean): QaPersonProfile => ({
    name: person.name, isExternal,
    ...Object.fromEntries(['avatar', 'color', 'jobTitle'].flatMap(key =>
      typeof person[key] === 'string' && person[key].trim() ? [[key, person[key]]] : [])),
  });
  const displayMetadata = (memberProfiles: Record<string, QaPersonProfile>) => ({ memberProfiles,
    memberNames: Object.fromEntries(Object.entries(memberProfiles).map(([id, person]) => [id, person.name])) });
  async function classifyDirectory(people: Row[]): Promise<Row[]> {
    const ids = [...new Set(people.map(person => id(person.id)))], internal = new Set<string>();
    for (let offset = 0; offset < ids.length; offset += 100) {
      const batch = ids.slice(offset, offset + 100);
      for (const person of await db.rows('members', { select: 'id', id: `in.(${batch.join(',')})`, limit: 100 }))
        if (batch.includes(person.id)) internal.add(person.id);
    }
    // The owning livo_qa_external_read(profile) RPC unions only members and external_qa_accounts rows.
    // Its already-authorized IDs are classified without widening the directory.
    return people.map(person => ({ ...person, isExternal: !internal.has(person.id) }));
  }
  /** Display metadata for an already-authorized page, never assignment candidates. */
  async function listMemberProfiles(issues: QaIssue[]): Promise<Record<string, QaPersonProfile>> {
    const byProject = new Map<string, Set<string>>();
    for (const issue of issues) {
      const people = [issue.assigneeId, issue.qaOwnerId].filter((value): value is string =>
        typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(value));
      if (!people.length) continue;
      const refs = byProject.get(issue.projectId) || new Set<string>();
      people.forEach(person => refs.add(person));
      byProject.set(issue.projectId, refs);
    }
    const ids = [...new Set([...byProject.values()].flatMap(refs => [...refs]))];
    if (!ids.length) return {};
    // Internal members keep their names even when an id resembles an external id.
    const internal = await db.rows('members', { select: 'id,name', id: `in.(${ids.join(',')})`, limit: ids.length });
    const internalIds = new Set(internal.map(person => person.id));
    const labels = new Map<string, QaPersonProfile>(internal.filter(person => ids.includes(person.id)
      && typeof person.name === 'string' && person.name.trim()).map(person => [person.id, displayProfile(person, false)]));
    await Promise.all([...byProject].map(async ([projectId, refs]) => {
      const missing = new Set([...refs].filter(person => !internalIds.has(person)));
      if (!missing.size) return;
      // One directory read per distinct project; never one lookup per card or a
      // global external-account scan. Revoked/ungranted strangers stay unknown.
      const roster: Row[] = await db.rpc('livo_qa_external_roster', { p_project_id: projectId });
      for (const person of roster) if (missing.has(person.id) && typeof person.name === 'string' && person.name.trim())
        labels.set(person.id, displayProfile(person, true));
    }));
    return Object.fromEntries(labels);
  }
  async function detailMemberProfiles(people: string[]): Promise<Record<string, QaPersonProfile>> {
    const names: Row[] = [];
    for (let offset = 0; offset < people.length; offset += 100) {
      const ids = people.slice(offset, offset + 100);
      const internal = await db.rows('members', { select: 'id,name', id: `in.(${ids.join(',')})`, limit: 100 });
      const named = new Set(internal.map(person => person.id));
      const missing = ids.filter(person => !named.has(person));
      const external = missing.length ? await db.rows('external_qa_accounts', {
        select: 'id,name', id: `in.(${missing.join(',')})`, limit: 100,
      }) : [];
      // The authorized detail itself proves these historical participants. An
      // inactive/revoked author stays a named author, never an assignment option.
      names.push(...internal.filter(person => ids.includes(person.id)).map(person => ({ id: person.id, ...displayProfile(person, false) })),
        ...external.filter(person => missing.includes(person.id)).map(person => ({ id: person.id, ...displayProfile(person, true) })));
    }
    return Object.fromEntries(names.filter(person => typeof person.name === 'string' && person.name.trim())
      .map(({ id, ...person }) => [id, person as QaPersonProfile]));
  }
  async function getIssue(issueId: string, actor: Row): Promise<QaIssue> {
    if (actor.external) return externalRead(actor, 'issue', { id: id(issueId) });
    const row = (await db.qaRows('qa_issues', { select: 'data', id: `eq.${id(issueId)}`, limit: 1 }))[0];
    if (!row) return fail('qa_issue_not_found', 404);
    return row.data;
  }
  async function deploymentPermission(actor: Row): Promise<boolean> {
    if (actor.external) return false;
    const [queue, toggles] = await Promise.all([
      db.rows('system_settings', { select: 'value', key: 'eq.deployment_queue', limit: 1 }),
      db.rows('system_settings', { select: 'value', key: 'eq.feature_toggles', limit: 1 }),
    ]);
    return isDeploymentQueueOperator(queue[0]?.value, toggles[0]?.value, actor.id);
  }
  async function coordination(projectId:string,includeArchived=false) {
    const project=(await db.rows('projects',{select:'id',id:`eq.${id(projectId)}`,...(includeArchived?{}:{is_archived:'eq.false'}),limit:1}))[0];
    if(!project)fail('qa_project_unavailable',404);
    const row=(await db.qaRows('qa_project_coordination',{select:'coordinator_id,version',id:`eq.${projectId}`,limit:1}))[0];
    return {projectId,coordinatorId:row?.coordinator_id??null,version:row?.version??0};
  }
  async function context(actor: Row, projectId: string, issue?: QaIssue, command?: QaCommand, createInput?: QaCreateInput): Promise<QaContext> {
    const candidateIds = new Set([actor.id, issue?.assigneeId, issue?.qaOwnerId]);
    for (const owner of [createInput?.assigneeId, createInput?.qaOwnerId]) {
      if (owner !== undefined && owner !== null) candidateIds.add(id(owner));
    }
    if (command?.type === 'request_handoff') candidateIds.add(id(command.nextOwnerId));
    if (command?.type === 'triage') { candidateIds.add(id(command.assigneeId)); candidateIds.add(id(command.qaOwnerId)); }
    if (command?.type === 'update_fields') {
      if (command.assigneeId !== null) candidateIds.add(id(command.assigneeId));
      if (command.qaOwnerId !== null) candidateIds.add(id(command.qaOwnerId));
    }
    const candidates = [...candidateIds].filter(Boolean).map(id);
    const destinationId = command?.type === 'update_fields' ? id(command.projectId) : projectId;
    const projectCandidates = [...new Set([id(projectId), destinationId])];
    const moving = destinationId !== projectId;
    const linked = command?.type === 'link_tasks' ? command.taskIds : moving ? issue?.taskIds ?? [] : [];
    if (!Array.isArray(linked) || linked.length > 50) fail('qa_invalid_tasks');
    if (actor.external) await Promise.all(projectCandidates.map(candidate =>
      externalRead(actor, 'coordination', { projectId: candidate })));
    const externalIds = candidates.filter(candidate => candidate.startsWith('eqa-'));
    const [members, projects, tasks, duplicates, environmentRows, fieldRows, externalMembers] = await Promise.all([
      actor.external ? externalRead(actor, 'people', { projectId: destinationId, ids: candidates })
        : db.rows('members', { select: 'id', id: `in.(${candidates.join(',')})`, is_active: 'eq.true' }),
      db.rows('projects', { select: 'id', id: `in.(${projectCandidates.join(',')})`, is_archived: 'eq.false' }),
      linked.length ? db.rows('tasks', { select: 'id', id: `in.(${linked.map(id).join(',')})`, project_id: `eq.${destinationId}` }) : [],
      // A duplicate must be another bug of the same project, as in the cloud.
      command?.type === 'close' && command.resolution === 'duplicate' ? db.qaRows('qa_issues', { select: 'id', id: `eq.${id(command.duplicateOfId)}`, project_id: `eq.${id(projectId)}`, limit: 1 }) : moving && issue?.duplicateOfId ? db.qaRows('qa_issues', { select: 'id', id: `eq.${id(issue.duplicateOfId)}`, project_id: `eq.${destinationId}`, limit: 1 }) : [],
      db.rows('system_settings', { select: 'value', key: 'eq.deployment_environments', limit: 1 }),
      !issue || command?.type === 'edit' ? db.rows('system_settings', { select: 'value', key: 'eq.qa_custom_fields', limit: 1 }) : [],
      !actor.external && externalIds.length ? db.rpc('livo_qa_external_roster', { p_project_id: destinationId }) : [],
    ]);
    const [config, deploymentOperator] = await Promise.all([
      actor.external ? externalRead(actor, 'coordination', { projectId }) : coordination(projectId),
      deploymentPermission(actor),
    ]);
    const environments = parseDeploymentEnvironments(environmentRows[0]?.value);
    if (!environments) return fail('qa_invalid_environment');
    return { ...(!issue || command?.type === 'edit' ? { fieldConfiguration: parseQaFieldConfiguration(fieldRows[0]?.value) } : {}), environmentValues: environments.values, actor: { id: actor.id, role: actor.role, qaAdmin: actor.qaAdmin, deploymentOperator, qaCoordinatorProjectIds:config.coordinatorId===actor.id?[projectId]:[] }, workspaceId: WORKSPACE, now: now(), newId: () => crypto.randomUUID(),
      memberIds: new Set([...members.map((m: Row) => m.id),
        ...externalMembers.filter((m: Row) => m.is_active && externalIds.includes(m.id)).map((m: Row) => m.id)]),
      projectIds: new Set(projects.map(p => p.id)),
      taskIds: new Set(tasks.map(t => t.id)), duplicateIssueIds: new Set(duplicates.map(d => d.id)) };
  }
  // A new bug goes to the project's active QA coordinator, otherwise to the admins.
  async function triagers(projectId: string): Promise<string[]> {
    const { coordinatorId } = await coordination(projectId);
    const rows = await db.rows('members', { select: 'id,role', is_active: 'eq.true',
      or: `(role.in.(admin,super_admin)${coordinatorId ? `,id.eq.${id(coordinatorId)}` : ''})` });
    const coordinator = rows.filter(row => row.id === coordinatorId);
    return (coordinator.length ? coordinator : rows).map(row => String(row.id));
  }
  async function replay(actor: Row, request: Row, hash: string) {
    const receipt = actor.external
      ? await externalRead(actor, 'receipt', { id: id(request.id), commandId: commandId(request.commandId) })
      : (await db.qaRows('qa_commands', { select: '*', id: `eq.${commandId(request.commandId)}`, limit: 1 }))[0];
    if (!receipt) return undefined;
    if (receipt.actor_id !== actor.id || receipt.issue_id !== request.id || receipt.payload_hash !== hash) fail('qa_command_id_reused', 409);
    return receipt.response;
  }
  async function commit(actor: Row, request: Row, hash: string, data: unknown, kind: string, type: string, sourceIssue?: QaIssue, before?: QaIssue,
    attachmentIds: string[] = [], mentionIds: string[] = []) {
    const issue = sourceIssue || data as QaIssue;
    const recipients = qaNotificationRecipients(issue, type === 'created' ? 'create' : type as QaCommand['type'] | 'comment', actor.id, type === 'created' ? await triagers(issue.projectId) : []);
    const result = await db.rpc('livo_qa_commit', { p_auth_id: actor.authId, p_issue_id: request.id,
      p_command_id: commandId(request.commandId), p_payload_hash: hash, p_expected_version: request.expectedVersion ?? null,
      p_kind: kind, p_data: data, p_event: { slackIdentity:actor.slackIdentity, slackSource:actor.slackSource, id: crypto.randomUUID(), type, detail: qaEventDetail(issue, type, before), recipients,
        deliveryAppBase: env.get('APP_BASE_URL') || '',
        ...(attachmentIds.length ? { attachmentIds } : {}), ...(mentionIds.length ? { mentionIds } : {}) } });
    const sync = syncQaSlackIssue(env, kind === 'comment' ? issue : result).catch(() => console.error('QA Slack card refresh failed'));
    const runtime = globalThis as unknown as { EdgeRuntime?: { waitUntil?: (work: Promise<unknown>) => void } };
    if (runtime.EdgeRuntime?.waitUntil) runtime.EdgeRuntime.waitUntil(sync); else await sync;
    return result;
  }
  return { async handle(raw: unknown): Promise<any> {
    const request = object(raw), actor = await authenticate(request.action === 'external_profile');
    if (request.action === 'external_profile') {
      if (!actor.external) return { external: false };
      const profile = await externalRead(actor, 'profile');
      return { ...profile, members: await classifyDirectory(profile.members) };
    }
    if (actor.external && !EXTERNAL_QA_ACTIONS.has(request.action)) fail('qa_forbidden', 403);
    switch (request.action) {
      case 'external_notifications':
      case 'external_notification_read': {
        if (!actor.external) fail('qa_forbidden', 403);
        if (request.action === 'external_notifications') {
          const offset = request.offset ?? 0;
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) fail('qa_invalid_request');
          return db.rpc('livo_qa_external_inbox', { p_auth_id: actor.authId, p_action: 'list', p_offset: offset });
        }
        return db.rpc('livo_qa_external_inbox', {
          p_auth_id: actor.authId, p_action: 'read', p_notice_id: notificationId(request.id),
        });
      }
      case 'task_references': {
        if (!actor.external) fail('qa_forbidden', 403);
        const requestedIds = request.taskIds;
        if (requestedIds !== undefined && (!Array.isArray(requestedIds) || requestedIds.length > 50)) fail('qa_invalid_tasks');
        return externalRead(actor, 'task_references', {
          projectId: id(request.projectId), offset: request.offset, search: request.search,
          ...(requestedIds === undefined ? {} : { taskIds: requestedIds.map(id) }),
        });
      }
      case 'versions': {
        const projectId = id(request.projectId);
        if (actor.external) return qaVersionSuggestions(await externalRead(actor, 'versions', { projectId }), WORKSPACE, projectId);
        const project = (await db.rows('projects', { select: 'id', id: `eq.${projectId}`, limit: 1 }))[0];
        if (!project) fail('qa_project_unavailable', 403);
        // Read only version-bearing fields, with the same server-only QA scope.
        const rows = await db.all('qa_issues', { project_id: `eq.${projectId}`,
          select: 'workspaceId:workspace_id,projectId:project_id,observedVersion:data->>observedVersion,targets:data->targets,runs:data->runs' });
        return qaVersionSuggestions(rows as Array<{workspaceId:string;projectId:string}>, WORKSPACE, projectId);
      }
      case 'get_coordination': return actor.external
        ? externalRead(actor, 'coordination', { projectId: id(request.projectId) }) : coordination(id(request.projectId));
      case 'deployment_permission': return { deploymentOperator: await deploymentPermission(actor) };
      // The projects whose QA the caller coordinates, so cards can offer triage outside the selected project.
      case 'my_coordination': {
        if (actor.external) return { projectIds: [] };
        const rows = await db.all('qa_project_coordination', { select: 'id', coordinator_id: `eq.${actor.id}` });
        const projectIds: string[] = [];
        for (let offset = 0; offset < rows.length; offset += 40) {
          const ids = rows.slice(offset, offset + 40).map(row => id(row.id));
          const open = await db.page('projects', { select: 'id', id: `in.(${ids.join(',')})`, is_archived: 'eq.false' });
          for (const row of open.rows) projectIds.push(id(row.id));
        }
        return { projectIds: projectIds.sort() };
      }
      case 'members': case 'project_people': {
        const projectId = id(request.projectId);
        const offset=request.offset??0,search=typeof request.search==='string'?request.search.trim():'';
        if(!Number.isSafeInteger(offset)||offset<0||offset>100000||search.length>100)fail('qa_invalid_request');
        if (actor.external) {
          const page = await externalRead(actor, 'members', { projectId, offset, search });
          // Classify only the already-authorized display IDs. Internal member IDs
          // may legitimately start with eqa-; a name prefix is not a role proof.
          const ids = page.members.map((person: Row) => id(person.id));
          const internal = new Set((ids.length ? await db.rows('members', {
            select: 'id', id: `in.(${ids.join(',')})`,
          }) : []).map((person: Row) => person.id));
          return { ...page, members: page.members.map((person: Row) => ({ ...person, isExternal: !internal.has(person.id) })) };
        }
        if (request.action === 'project_people') {
          const page = await db.rpc('livo_qa_internal_external_people', {
            p_auth_id: actor.authId, p_project_id: projectId, p_search: search, p_offset: offset,
          });
          return { ...page, members: page.members.map((person: Row) => ({ ...person, isExternal: true })) };
        }
        await coordination(projectId);
        // The database orders the complete authorized roster before pagination;
        // null ranks use the same 99 fallback as team management.
        return db.rpc('livo_qa_member_display_page', {
          p_auth_id: actor.authId, p_project_id: projectId, p_search: search, p_offset: offset,
        });
      }
      case 'filter_people': {
        const offset = request.offset ?? 0, projectIds = request.projectIds;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000 || projectIds !== undefined &&
          (!Array.isArray(projectIds) || projectIds.length > 1000 || new Set(projectIds).size !== projectIds.length)) fail('qa_invalid_request');
        const page = await db.rpc('livo_qa_filter_people', { p_auth_id: actor.authId,
          p_project_ids: projectIds === undefined ? null : projectIds.map(id), p_offset: offset });
        return { ...page, members: page.members.map((person: Row) => ({ ...person, isExternal: true })) };
      }
      case 'notification_people': return loadQaNotificationPeople(db, actor.id, request.notificationIds);
      case 'save_coordination': {
        const projectId=id(request.projectId),coordinatorId=request.coordinatorId===null?null:id(request.coordinatorId);
        if(!Number.isSafeInteger(request.expectedVersion)||request.expectedVersion<0)fail('qa_invalid_version');
        return db.rpc('livo_qa_save_coordination',{p_auth_id:actor.authId,p_project_id:projectId,p_coordinator_id:coordinatorId,
          p_expected_version:request.expectedVersion,p_command_id:commandId(request.commandId),p_payload_hash:await qaPayloadHash(request),p_slack_identity:actor.slackIdentity});
      }
      case 'get_display_settings': {
        const row = (await db.rows('system_settings', { select: 'value', key: 'eq.qa_display_settings', limit: 1 }))[0];
        return parseQaDisplaySettings(row?.value);
      }
      case 'save_display_settings': {
        if (actor.role !== 'super_admin') fail('qa_forbidden', 403);
        const configuration = validateQaDisplaySettings(request.configuration);
        return db.rpc('livo_qa_save_display_settings', { p_auth_id: actor.authId, p_configuration: configuration });
      }
      case 'get_manual_state_visibility': {
        const row = (await db.rows('system_settings', { select: 'value', key: 'eq.qa_manual_state_visibility', limit: 1 }))[0];
        return parseQaManualStateVisibility(row?.value);
      }
      case 'save_manual_state_visibility': {
        if (!canManageQaConfiguration({role:actor.role,qaAdmin:actor.qaAdmin})) fail('qa_forbidden', 403);
        const configuration = validateQaManualStateVisibility(request.configuration);
        return db.rpc('livo_qa_save_manual_state_visibility', { p_auth_id: actor.authId, p_configuration: configuration });
      }
      case 'get_workflow': {
        const row = (await db.rows('system_settings', { select: 'value', key: 'eq.qa_workflow', limit: 1 }))[0];
        return parseQaWorkflow(row?.value);
      }
      case 'save_workflow': {
        if (!canManageQaConfiguration({role:actor.role,qaAdmin:actor.qaAdmin})) fail('qa_forbidden', 403);
        validateQaWorkflow(request.workflow);
        return db.rpc('livo_qa_save_workflow', { p_auth_id: actor.authId, p_workflow: parseQaWorkflow(request.workflow) });
      }
      case 'get_field_configuration': {
        const row = (await db.rows('system_settings', { select: 'value', key: 'eq.qa_custom_fields', limit: 1 }))[0];
        return parseQaFieldConfiguration(row?.value);
      }
      case 'save_field_configuration': {
        if (!canManageQaConfiguration({role:actor.role,qaAdmin:actor.qaAdmin})) fail('qa_forbidden',403);
        const row = (await db.rows('system_settings', { select: 'value', key: 'eq.qa_custom_fields', limit: 1 }))[0];
        const configuration = validateQaFieldConfiguration(request.configuration, parseQaFieldConfiguration(row?.value));
        return db.rpc('livo_qa_save_field_configuration', { p_auth_id: actor.authId, p_configuration: configuration });
      }
      case 'list': {
        const input: QaListInput = request.input == null ? {} : object(request.input);
        const offset = input.offset ?? 0, limit = input.limit ?? 50;
        if (!Number.isInteger(offset) || offset < 0 || offset > 100000 || !Number.isInteger(limit) || limit < 1 || limit > 100) fail('qa_invalid_page');
        const filters = normalizeQaListFilters(input, id);
        // Same order as compareQaIssues in domain.ts and the cloud list.
        const tie = 'updated_at.desc,id';
        const order = filters.sort === 'updated' ? `updated_at.${filters.direction},id`
          : filters.sort === 'priority' ? `data->priority.${filters.direction === 'asc' ? 'desc' : 'asc'},${tie}`
          : filters.sort === 'createdAt' ? `data->>createdAt.${filters.direction},${tie}`
          : `data->>dueDate.${filters.direction}.nullslast,${tie}`;
        const query: Row = { select: 'data', workspace_id: `eq.${WORKSPACE}`, order, offset, limit };
        if (input.projectId) query.project_id = `eq.${id(input.projectId)}`;
        if (input.state) { if (!QA_STATES.includes(input.state)) fail('qa_invalid_state'); query.state = `eq.${input.state}`; }
        if (input.states !== undefined) {
          if (input.state || !Array.isArray(input.states) || !input.states.length || input.states.length > QA_STATES.length
            || new Set(input.states).size !== input.states.length || input.states.some(state => !QA_STATES.includes(state))) fail('qa_invalid_state');
          query.state = `in.(${input.states.join(',')})`;
        }
        // "involved": any bug the actor fixes, verifies or reported (My QA's default).
        if (input.mine === 'involved') query.or = `(assignee_id.eq.${actor.id},qa_owner_id.eq.${actor.id},reporter_id.eq.${actor.id})`;
        // "handoff": an open handoff waiting on the actor (My assignments).
        else if (input.mine === 'handoff') { query['data->handoff->>nextOwnerId'] = `eq.${actor.id}`; query['data->handoff->>resolvedAt'] = 'is.null'; }
        else if (input.mine) {
          const column = ({ assigned: 'assignee_id', testing: 'qa_owner_id', reported: 'reporter_id' } as Row)[input.mine];
          if (!column) fail('qa_invalid_filter'); query[column] = `eq.${actor.id}`;
        }
        if (input.search) {
          // "#1a2b3c4d" (the short id on cards) or a full id searches ids; anything else searches titles.
          const idTerm = qaIdSearch(text(input.search, 100));
          if (idTerm) query.id = `ilike.*${idTerm.replace(/[\\%_*]/g, '\\$&')}*`;
          else query.title = `ilike.*${text(input.search, 100).replace(/[\\%_*]/g, '\\$&')}*`;
        }
        // A column already fixed by projectId or "mine" keeps its value only if the list allows it.
        let none = false;
        const anyOf = (column: string, values: (string | number)[] | undefined) => {
          if (!values) return;
          const fixed = query[column];
          if (typeof fixed === 'string' && fixed.startsWith('eq.')) { if (!values.map(String).includes(fixed.slice(3))) none = true; }
          else query[column] = `in.(${values.join(',')})`;
        };
        anyOf('project_id', filters.projectIds); anyOf('assignee_id', filters.assigneeIds); anyOf('qa_owner_id', filters.qaOwnerIds);
        anyOf('reporter_id', filters.reporterIds); anyOf('data->>priority', filters.priorities); anyOf('data->>severity', filters.severities);
        if (none) return { issues: [], total: 0, hasMore: false } satisfies QaListResult;
        if (actor.external) {
          // The scoped RPC must finish authorizing/filtering the page before
          // its participant IDs may be used for display metadata.
          const result: QaListResult = await externalRead(actor, 'list', { ...input, ...filters, offset, limit });
          return { ...result, ...displayMetadata(await listMemberProfiles(result.issues)) } satisfies QaListResult;
        }
        const { rows, total } = await db.page('qa_issues', query, offset, limit);
        const issues: QaIssue[] = rows.map((r: Row) => r.data);
        return { issues, ...displayMetadata(await listMemberProfiles(issues)), total, hasMore: offset + rows.length < total } satisfies QaListResult;
      }
      case 'get': {
        if (actor.external) {
          const detail = await externalRead(actor, 'get', { id: id(request.id) });
          const issue: QaIssue = detail.issue;
          const people = [...new Set([issue.reporterId, issue.assigneeId, issue.qaOwnerId, issue.closedBy,
            issue.handoff?.nextOwnerId, issue.handoff?.requestedBy, issue.handoff?.acceptedBy, issue.handoff?.resolvedBy,
            ...issue.targets.map(target => target.deployedBy), ...issue.runs.map(run => run.testerId),
            ...detail.comments.map((row: Row) => row.actorId), ...detail.events.map((row: Row) => row.actorId),
            ...detail.events.flatMap((row: Row) => qaNotificationReferences(row.type, row.detail).members),
            ...detail.attachments.map((row: Row) => row.uploadedBy),
          ].filter((value): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(value)))];
          // External viewers keep the owning RPC's existing label scope. Do
          // not resolve additional comment-only/revoked authors through service role.
          const existing = people.flatMap(personId => Object.prototype.hasOwnProperty.call(detail.memberNames ?? {}, personId)
            && typeof detail.memberNames[personId] === 'string' && detail.memberNames[personId].trim()
            ? [{ id: personId, name: detail.memberNames[personId] }] : []);
          const classified = await classifyDirectory(existing);
          return { ...detail, memberProfiles: Object.fromEntries(classified.map(person =>
            [person.id, displayProfile(person, person.isExternal)])) };
        }
        const issue = await getIssue(request.id, actor);
        const [comments, events, attachments] = await Promise.all(['qa_comments', 'qa_events', 'qa_attachments'].map(table =>
          db.all(table, { issue_id: `eq.${issue.id}`, order: 'created_at,id' })));
        // Display labels come only from this authorized issue and its actual
        // comments, immutable history and evidence. Free-form text is not an ID list.
        const people = [...new Set([issue.reporterId, issue.assigneeId, issue.qaOwnerId, issue.closedBy,
          issue.handoff?.nextOwnerId, issue.handoff?.requestedBy, issue.handoff?.acceptedBy, issue.handoff?.resolvedBy,
          ...issue.targets.map(target => target.deployedBy), ...issue.runs.map(run => run.testerId),
          ...comments.map(comment => comment.actor_id), ...events.map(event => event.actor_id),
          ...events.flatMap(event => qaNotificationReferences(event.type, event.detail).members),
          ...attachments.map(item => item.uploaded_by),
        ].filter((value): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(value)))];
        return { issue, ...displayMetadata(await detailMemberProfiles(people)), coordination:await coordination(issue.projectId,true), comments: comments.map(c => ({ id: c.id, issueId: c.issue_id, actorId: c.actor_id, body: c.body, createdAt: c.created_at })),
          events: events.map(e => ({ id: e.id, issueId: e.issue_id, actorId: e.actor_id, type: e.type, detail: e.detail, version: e.version, createdAt: e.created_at })),
          attachments: attachments.map(attachment) };
      }
      case 'create': case 'command': case 'comment': {
        id(request.id); commandId(request.commandId);
        const hash = await qaPayloadHash(request), previous = await replay(actor, request, hash);
        if (previous !== undefined) return previous;
        if (request.action === 'create') {
          qaEventAttachmentIds(request.attachmentIds, 'created');
          const input = object(request.input) as QaCreateInput;
          const issue = createQaIssue(input, request.id, await context(actor, input.projectId, undefined, undefined, input));
          return commit(actor, request, hash, issue, 'create', 'created');
        }
        const issue = await getIssue(request.id, actor);
        if (request.action === 'comment') {
          if (!canQaComment(issue, { id: actor.id, role: actor.role })) fail('qa_forbidden', 403);
          const attachmentIds = qaCommentAttachmentIds(request.attachmentIds);
          const mentionIds = qaCommentMentionIds(request.mentionIds);
          if (mentionIds.length && (typeof request.body !== 'string' || !request.body.trim())) fail('qa_invalid_comment_mentions');
          if (typeof request.body !== 'string' || request.body.length > 20000 || request.body.includes('\0') || (!request.body.trim() && !attachmentIds.length)) fail('qa_invalid_comment');
          const comment = { id: crypto.randomUUID(), issueId: issue.id, actorId: actor.id, body: request.body.trim(), attachmentIds, createdAt: now() };
          return commit(actor, request, hash, comment, 'comment', 'comment', issue, undefined, [], mentionIds);
        }
        if (!Number.isInteger(request.expectedVersion) || request.expectedVersion < 1) fail('qa_invalid_version');
        if (issue.version !== request.expectedVersion) fail('qa_version_conflict', 409);
        const command = object(request.command) as QaCommand;
        const attachmentIds = qaEventAttachmentIds(request.attachmentIds, command.type);
        const next = applyQaCommand(issue, command, await context(actor, issue.projectId, issue, command));
        return commit(actor, request, hash, next, 'command', command.type, undefined, issue, attachmentIds);
      }
      case 'delete': {
        const issue = await getIssue(request.id, actor);
        if (!Number.isInteger(request.expectedVersion) || request.expectedVersion < 1) fail('qa_invalid_version');
        if (issue.version !== request.expectedVersion) fail('qa_version_conflict', 409);
        if (!canQaDelete(issue, { id: actor.id, role: actor.role, qaAdmin: actor.qaAdmin })) fail('qa_forbidden', 403);
        // The database function checks the version and permission again inside its transaction.
        const result = await db.rpc('livo_qa_delete', { p_auth_id: actor.authId, p_issue_id: issue.id,
          p_expected_version: request.expectedVersion, p_identity: actor.slackIdentity });
        // Files go after the rows; a failed cleanup leaves an unreferenced object, never a broken bug.
        const paths = (Array.isArray(result?.paths) ? result.paths : []).filter((path: unknown): path is string => typeof path === 'string');
        if (paths.length) {
          try { await db.raw(`/storage/v1/object/${BUCKET}`, 'DELETE', { prefixes: paths }); }
          catch { console.error('QA evidence cleanup failed'); }
        }
        return { id: issue.id, deleted: true };
      }
      case 'upload_init': {
        const issue = await getIssue(request.id, actor), fileName = text(request.fileName, 255), mimeType = text(request.mimeType, 100).toLowerCase();
        if (/[\\/\r\n]/.test(fileName) || !MIMES.has(mimeType) || !Number.isSafeInteger(request.size) || request.size < 1 || request.size > QA_MAX_FILE_BYTES) fail('qa_invalid_file');
        const purpose = request.purpose ?? 'issue'; if (!['issue', 'comment'].includes(purpose)) fail('qa_invalid_file');
        const uploadId = crypto.randomUUID(), path = `default/${issue.id}/${uploadId}`, createdAt = now();
        if (actor.external) await db.rpc('livo_qa_external_reserve_upload', {
          p_auth_id: actor.authId, p_issue_id: issue.id, p_upload_id: uploadId, p_name: fileName, p_mime: mimeType, p_size: request.size, p_purpose: purpose,
        });
        else await db.request('/rest/v1/qa_uploads', 'POST', { id: uploadId, workspace_id: WORKSPACE, issue_id: issue.id, actor_id: actor.id,
          file_name: fileName, mime_type: mimeType, size: request.size, storage_path: path, created_at: createdAt, purpose,
          expires_at: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() });
        const signed = await db.request(`/storage/v1/object/upload/sign/${BUCKET}/${storagePath(path)}`, 'POST', {});
        const token = new URL(signed.url, env.get('SUPABASE_URL')).searchParams.get('token');
        if (!token) fail('qa_storage_unavailable', 503);
        return { id: uploadId, provider: 'supabase', partSize: 0, bucket: BUCKET, path, token };
      }
      case 'upload_complete': return attachment(await db.rpc('livo_qa_finalize_upload', { p_auth_id: actor.authId, p_upload_id: id(request.uploadId) }));
      case 'download': {
        const attachmentId = id(request.attachmentId);
        const row = await db.rpc('livo_qa_attachment_for_download', { p_auth_id: actor.authId, p_attachment_id: attachmentId });
        if (!row) fail('qa_attachment_not_found', 404);
        if (!actor.external) await getIssue(row.issue_id, actor);
        const response = await db.raw(`/storage/v1/object/authenticated/${BUCKET}/${storagePath(row.storage_path)}`, 'GET', undefined, {}, {}, 300000);
        return new Response(response.body, { headers: { 'Content-Type': row.mime_type, 'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-store', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(row.file_name)}` } });
      }
      case 'backup': {
        if (actor.role !== 'super_admin') fail('qa_forbidden', 403);
        const rows = await Promise.all(QA_BACKUP_TABLES.map(table => db.all(table)));
        return { tables: Object.fromEntries(QA_BACKUP_TABLES.map((table, index) => [table, rows[index]])) };
      }
      case 'restore': {
        if (actor.role !== 'super_admin') fail('qa_forbidden', 403);
        return db.rpc('livo_qa_restore', { p_auth_id: actor.authId, p_tables: validateQaBackup(request.tables), p_validate_only: request.validateOnly !== false });
      }
      default: return fail('qa_invalid_action');
    }
  } };
}
