/** Team JSON is a portable, partial export, never a complete recovery set. */
export type BackupBackend = 'postgres' | 'd1';
type Row = Record<string, unknown>;
export type Backup = Record<string, Row[]>;
export const BACKUP_PAGE_SIZE = 500;
const SHARED = [
  'release_batches', 'release_commands', 'release_events', 'release_batch_projects',
  'release_batch_tasks', 'release_outbox', 'release_slack_links', 'release_publications',
  'approval_rules', 'approval_rule_steps', 'approval_requests', 'approval_actions',
  'approval_command_receipts', 'tasks', 'members', 'projects',
  'statuses', 'sprints', 'task_deadline_history', 'task_reminder_preferences',
  'task_work_events', 'task_work_receipts', 'product_lines', 'comments',
  'task_specs', 'task_checks', 'task_todos', 'status_logs',
  'task_deployments', 'member_manuals', 'notifications', 'backup_settings',
  'activity_logs', 'task_attachments', 'user_column_configs', 'profiles',
  'qa_issues', 'qa_commands', 'qa_events', 'qa_comments',
  'qa_attachments', 'qa_slack_links', 'qa_project_coordination', 'qa_coordination_commands',
  'sprint_task_history', 'sprint_command_receipts', 'tags', 'task_tags',
  'custom_fields', 'task_custom_field_values', 'task_dependencies', 'time_entries',
];
export function backupTables(backend: BackupBackend): string[] {
  return [...SHARED, ...(backend === 'postgres' ? ['qa_uploads'] : ['approval_events', 'qa_restore_batches'])];
}

export function backupKeys(table: string, backend: BackupBackend): string[] {
  if (table === 'release_batch_projects') return ['batch_id', 'project_id'];
  if (table === 'release_batch_tasks') return ['batch_id', 'task_id'];
  if (table === 'release_publications') return ['batch_id'];
  if (backend === 'postgres' && ['approval_command_receipts', 'task_work_receipts', 'sprint_command_receipts'].includes(table)) {
    return ['command_id'];
  }
  return ['id'];
}

function assertRows(table: string, backend: BackupBackend, rows: Row[], expected: unknown): void {
  if (!Array.isArray(rows) || rows.length !== expected) throw new Error('Invalid backup count: ' + table);
  const keys = backupKeys(table, backend);
  const seen = new Set<string>();
  for (const row of rows) {
    const values = keys.map(key => row?.[key]);
    if (values.some(value => value === undefined || value === null || value === '')) throw new Error('Missing backup key: ' + table);
    const key = JSON.stringify(values);
    if (seen.has(key)) throw new Error('Duplicate backup key: ' + table);
    seen.add(key);
  }
}

async function sha256(rows: Row[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(rows));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
}

/** Only tables in this manifest are covered. Auxiliary manifests are not business rows. */
export async function finishSnapshot(backup: Backup, backend: BackupBackend, counts: Record<string, number>) {
  const tables = backupTables(backend);
  const hashes: Record<string, string> = {};
  let totalRecords = 0;
  for (const table of tables) {
    assertRows(table, backend, backup[table], counts[table]);
    hashes[table] = await sha256(backup[table]);
    totalRecords += counts[table];
  }
  backup.kb_backup_manifest = [{
    status: 'excluded_requires_server_backup',
    scope: 'knowledge_pages_revisions_permissions_private_storage',
    complete_workspace_backup: false,
  }];
  backup.json_backup_manifest = [{
    version: 1, backend, completeWorkspaceBackup: false,
    scope: 'listed_tables_only', tables, counts, hashes, totalRecords,
    hashAlgorithm: 'SHA-256 of UTF-8 JSON.stringify(tableRows)',
    excludes: [
      'all_unlisted_tables', 'auth_roles_permissions', 'system_settings_and_secrets',
      'knowledge_base', 'private_task_comment_uploads_and_receipts', 'all_storage_object_bytes',
      'temporary_cleanup_tokens_and_delivery_leases', 'runtime_configuration_and_database_schema',
    ],
  }];
  return totalRecords;
}

/** Legacy exports have no checksums. Never use this check to authorize a restore. */
export async function verifySnapshot(backup: Backup) {
  if (!('json_backup_manifest' in backup)) return 'legacy';
  const header = backup.json_backup_manifest;
  const manifest = header?.[0];
  if (!Array.isArray(header) || header.length !== 1 || manifest?.version !== 1 ||
      (manifest.backend !== 'postgres' && manifest.backend !== 'd1')) throw new Error('Invalid backup manifest');
  const counts = manifest.counts as Row;
  const hashes = manifest.hashes as Row;
  let total = 0;
  for (const table of backupTables(manifest.backend)) {
    assertRows(table, manifest.backend, backup[table], counts?.[table]);
    if (await sha256(backup[table]) !== hashes?.[table]) throw new Error('Invalid backup checksum: ' + table);
    total += backup[table].length;
  }
  if (total !== manifest.totalRecords) throw new Error('Invalid backup total');
  return 'verified';
}
