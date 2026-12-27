// Deleting a project: with everything in it and in one transaction, or not at all.
//
// The same call answers what stands in the way and, once the person has confirmed how many
// tasks and bugs go with it, deletes. Without these numbers it changes nothing. The Docker
// counterpart is livo_project_delete in supabase/migrations/20261228_project_delete.sql.
import type { AuthCtx, Ctx, Env } from './env';
import { knowledgePermissionSql } from './knowledgeSql';
import { liveMember, liveMemberSql } from './liveMember';
import { notifyChanges } from './notify';
import { rowToWire } from './meta';
import { TABLES } from './tables';
import { dispatchWebhooks } from './functions/webhooks';

export interface ProjectDeleteAnswer {
  deleted: boolean;
  /** Somebody else deleted it, or this is the answer to a second try. */
  missing: boolean;
  tasks: number;
  /** Also the closed ones. They have no other place: a bug without its project is in no list. */
  bugs: number;
  /** Pages of the knowledge base. Of the hidden ones the caller learns the number only. */
  pages: number;
  hidden_pages: number;
  releases: number;
  /** Tasks that wait for an approval. */
  approvals: number;
  /** Tasks in other projects whose approval history needs a rule of this one. */
  moved_approvals: number;
  too_large: boolean;
}

export class ProjectDeleteError extends Error {
  constructor(message: string, public status: 400 | 403 | 409 | 500 = 400) { super(message); }
}

// History has no index by task, and uploads have none by bug, so the database looks through all
// of them for every task and bug it deletes. This many looks take about five seconds, during which nobody else is answered.
export const MOST_LOOKS = 200_000_000;

const blocked = (found: ProjectDeleteAnswer) =>
  !!(found.pages || found.releases || found.approvals || found.moved_approvals || found.too_large);

async function look(env: Env, auth: AuthCtx, ws: string, project: string): Promise<ProjectDeleteAnswer> {
  const view = knowledgePermissionSql('k.id', 'view', auth);
  const own = 'SELECT id FROM tasks WHERE workspace_id=?1 AND project_id=?2';
  // Beta keeps many teams in one database. For a deleted task or comment it looks through the rows
  // of all of them (no index), for a deleted bug through this team's only.
  const all = (table: string) => `(SELECT count(*) FROM ${table})`;
  const ours = (table: string) => `(SELECT count(*) FROM ${table} WHERE workspace_id=?1)`;
  const [counted, seen] = await Promise.all([
    env.DB.prepare(`SELECT
      EXISTS(SELECT 1 FROM projects WHERE workspace_id=?1 AND id=?2) AS here,
      (SELECT count(*) FROM tasks WHERE workspace_id=?1 AND project_id=?2) AS tasks,
      (SELECT count(*) FROM kb_pages WHERE workspace_id=?1 AND project_id=?2) AS pages,
      (SELECT count(*) FROM (SELECT batch_id FROM release_batch_projects WHERE workspace_id=?1 AND project_id=?2
        UNION SELECT batch_id FROM release_batch_tasks WHERE workspace_id=?1 AND task_id IN (${own}))) AS releases,
      (SELECT count(*) FROM tasks t WHERE t.workspace_id=?1 AND t.project_id=?2 AND (t.current_approval_id IS NOT NULL
        OR t.approval_status='pending_approval' OR t.id IN (SELECT task_id FROM approval_requests WHERE workspace_id=?1 AND status='pending'))) AS approvals,
      (SELECT count(DISTINCT r.task_id) FROM approval_requests r JOIN approval_rules a ON a.workspace_id=r.workspace_id AND a.id=r.rule_id
        JOIN tasks t ON t.workspace_id=r.workspace_id AND t.id=r.task_id WHERE r.workspace_id=?1 AND a.project_id=?2 AND t.project_id<>?2) AS moved_approvals,
      (SELECT count(*) FROM qa_issues WHERE workspace_id=?1 AND project_id=?2) AS bugs,
      (SELECT count(*) FROM comments WHERE workspace_id=?1 AND task_id IN (${own})) * ${all('task_comment_uploads')} AS by_comment,
      ${['task_work_events', 'task_work_receipts', 'task_deadline_history', 'task_reminder_preferences', 'external_action_logs', 'release_batch_tasks'].map(all).join('+')} AS by_task,
      ${['qa_upload_sessions', 'qa_slack_links'].map(ours).join('+')} AS by_bug`)
      .bind(ws, project).first<Record<string, number>>(),
    env.DB.prepare(`SELECT count(*) AS pages FROM kb_pages k WHERE k.workspace_id=? AND k.project_id=? AND ${view.sql}`)
      .bind(ws, project, ...view.params).first<{ pages: number }>(),
  ]);
  if (!counted || !seen) throw new ProjectDeleteError('project_delete_failed', 500);
  const { here, tasks, pages, releases, approvals, moved_approvals, bugs, by_comment, by_task, by_bug } = counted;
  return { deleted: false, missing: !here, tasks, bugs, pages, hidden_pages: Math.max(0, pages - seen.pages), releases, approvals, moved_approvals,
    too_large: by_comment + tasks * by_task + bugs * by_bug > MOST_LOOKS };
}

const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

export async function deleteProject(env: Env, ctx: Ctx, auth: AuthCtx, args: Record<string, unknown>): Promise<ProjectDeleteAnswer> {
  const project = args.p_project_id, tasks = args.p_expected_tasks ?? null, bugs = args.p_expected_bugs ?? null, detail = args.p_detail ?? null;
  const ws = auth.member.workspaceId;
  if (typeof project !== 'string' || !project || project.length > 200
    || Object.keys(args).some(key => !['p_project_id', 'p_expected_tasks', 'p_expected_bugs', 'p_detail'].includes(key))
    || (tasks === null ? bugs !== null : !count(tasks) || !count(bugs))
    || (detail !== null && (typeof detail !== 'string' || detail.length > 1000))) throw new ProjectDeleteError('project_delete_invalid');
  const allowed = async () => { if ((await liveMember(env, auth, { strict: true }))?.role !== 'super_admin') throw new ProjectDeleteError('project_delete_forbidden', 403); };
  await allowed();

  const found = await look(env, auth, ws, project);
  if (tasks === null || found.missing || found.tasks !== tasks || found.bugs !== bugs || blocked(found)) return found;

  // Something may have been added since. What has no rule of its own in the database is counted
  // again in the same transaction: a text that isn't JSON makes SQLite refuse all of it.
  const live = liveMemberSql(auth, 'm', { strict: true });
  const here = 'workspace_id=? AND project_id=?', ofBug = `workspace_id=? AND issue_id IN (SELECT id FROM qa_issues WHERE ${here})`;
  const run = (sql: string, ...params: unknown[]) => env.DB.prepare(sql).bind(...params);
  const statements = {
    guard: run(`SELECT json(CASE WHEN (SELECT count(*) FROM tasks WHERE ${here})=? AND (SELECT count(*) FROM qa_issues WHERE ${here})=?
      AND EXISTS(SELECT 1 FROM members m WHERE ${live.sql} AND m.role='super_admin') THEN '1' ELSE 'changed' END)`, ws, project, tasks, ws, project, bugs, ...live.params),
    // Bugs like deleteIssue in qa.ts, with everything that hangs on them first.
    files: run(`SELECT storage_key,NULL AS multipart_id FROM qa_attachments WHERE ${ofBug}
      UNION SELECT storage_key,CASE WHEN state<>'complete' THEN multipart_id END FROM qa_upload_sessions WHERE ${ofBug}`, ws, ws, project, ws, ws, project),
    // Only finalized uploads were added to the workspace's used bytes (qa_attachment_finalize).
    space: run(`UPDATE workspaces SET storage_used_bytes=MAX(0,storage_used_bytes-(SELECT COALESCE(SUM(size),0) FROM qa_attachments WHERE ${ofBug} AND restored_by IS NULL)) WHERE id=?`, ws, ws, project, ws),
    parts: run(`DELETE FROM qa_upload_parts WHERE workspace_id=? AND upload_id IN (SELECT id FROM qa_upload_sessions WHERE ${ofBug})`, ws, ws, ws, project),
    ...Object.fromEntries(['qa_upload_sessions', 'qa_attachments', 'qa_comments', 'qa_events', 'qa_slack_links', 'qa_commands']
      .map(table => [table, run(`DELETE FROM ${table} WHERE ${ofBug}`, ws, ws, project)])),
    notices: run(`DELETE FROM notifications WHERE workspace_id=? AND type='qa_update' AND CASE WHEN json_valid(content) THEN json_extract(content,'$.issueId') END IN (SELECT id FROM qa_issues WHERE ${here})`, ws, ws, project),
    bugs: run(`DELETE FROM qa_issues WHERE ${here}`, ws, project),
    // Subtasks first. A parent that goes before them would change every one of them once more.
    subtasks: run(`DELETE FROM tasks WHERE ${here} AND parent_task_id IS NOT NULL RETURNING id,task_key`, ws, project),
    // The tasks before the project: a rule for approvals stays as long as a request used it.
    tasks: run(`DELETE FROM tasks WHERE ${here} RETURNING id,task_key`, ws, project),
    coordinator: run('DELETE FROM qa_project_coordination WHERE workspace_id=? AND id=?', ws, project),
    coordination: run(`DELETE FROM qa_coordination_commands WHERE ${here}`, ws, project),
    activity: run(`INSERT INTO activity_logs(workspace_id,id,user_id,action,target_type,detail,created_at)
      SELECT workspace_id,?,?,'delete_project','project',COALESCE(?,name||' ('||key||')'),? FROM projects WHERE workspace_id=? AND id=? RETURNING *`,
      crypto.randomUUID(), auth.member.id, detail, new Date().toISOString(), ws, project),
    project: run('DELETE FROM projects WHERE workspace_id=? AND id=? RETURNING *', ws, project),
  };
  let rows: Record<keyof typeof statements, Record<string, unknown>[]>;
  try {
    const results = await env.DB.batch<Record<string, unknown>>(Object.values(statements));
    rows = Object.fromEntries(Object.keys(statements).map((name, index) => [name, results[index]?.results ?? []])) as typeof rows;
  } catch {
    // All or nothing, so another look says which of the two, and why.
    const now = await look(env, auth, ws, project);
    if (now.missing) return { ...found, deleted: true };
    if (now.tasks !== tasks || now.bugs !== bugs || blocked(now)) return now;
    await allowed();
    throw new ProjectDeleteError('project_delete_failed', 500);
  }
  if (!rows.project.length) return { ...found, missing: true };
  // One event for all of it. Every open page drops the project's tasks and bugs by itself.
  notifyChanges(env, ctx, [
    ...rows.project.map(row => ({ table: 'projects', eventType: 'DELETE' as const, new: null, old: rowToWire(row, TABLES.projects!) })),
    ...rows.activity.map(row => ({ table: 'activity_logs', eventType: 'INSERT' as const, new: rowToWire(row, TABLES.activity_logs!), old: null })),
  ], ws);
  const gone = [...rows.subtasks, ...rows.tasks];
  if (gone.length) ctx.waitUntil(dispatchWebhooks(env, 'task_deleted', gone.map(row => ({ workspace_id: ws, ...row, project_id: project }))));
  if (rows.files.length) ctx.waitUntil(removeFiles(env, rows.files as unknown as StoredFile[]).catch(() => console.error('project_delete_storage_cleanup_failed')));
  return { ...found, deleted: true };
}

interface StoredFile { storage_key: string; multipart_id: string | null }
// Stored files go after the rows; a failed cleanup leaves an unreferenced object, never a broken bug.
async function removeFiles(env: Env, files: StoredFile[]) {
  for (const file of files) if (file.multipart_id) {
    try { await env.ATTACHMENTS.resumeMultipartUpload(file.storage_key, file.multipart_id).abort(); } catch { /* already finished or gone */ }
  }
  const keys = [...new Set(files.map(file => file.storage_key))];
  for (let i = 0; i < keys.length; i += 1000) await env.ATTACHMENTS.delete(keys.slice(i, i + 1000));
}
