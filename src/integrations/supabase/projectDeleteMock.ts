import type { ProjectContents } from '@/lib/projectDelete';
import { generateId } from '@/lib/generateId';
import { demoIssues } from '@/lib/qa/demoIssues';
import { knowledgeMockVisible } from './knowledgeWorkMock';
import { sprintMockTaskChange } from './sprintMock';

type Row = Record<string, unknown>;
type Store = Record<string, Row[]>;

/** livo_project_delete for the demo: the same answers and rules as worker/src/projectDelete.ts. */
export function projectDeleteMock(db: Store, authId: string | undefined, args: Row): ProjectContents {
  const project = db.projects?.find(row => row.id === args.p_project_id);
  const actor = db.members?.find(row => row.auth_id === authId && row.is_active !== false);
  if (!authId || actor?.role !== 'super_admin') throw new Error('project_delete_forbidden');
  const tasks = (db.tasks || []).filter(row => row.project_id === args.p_project_id), ids = new Set(tasks.map(row => row.id));
  const pages = (db.kb_pages || []).filter(row => row.project_id === args.p_project_id);
  const bugs = [...demoIssues.values()].filter(({ issue }) => issue.projectId === args.p_project_id);
  const requests = db.approval_requests || [];
  const rules = new Set((db.approval_rules || []).filter(row => row.project_id === args.p_project_id).map(row => row.id));
  const waiting = new Set(requests.filter(row => row.status === 'pending').map(row => row.task_id));
  const found: ProjectContents = {
    deleted: false, missing: !project, tasks: tasks.length, bugs: bugs.length, pages: pages.length,
    hidden_pages: pages.filter(row => !knowledgeMockVisible(db, authId, 'kb_pages', row as never)).length,
    // Releases of the demo live inside their own page and never touch these tables.
    releases: 0,
    approvals: tasks.filter(row => row.current_approval_id || row.approval_status === 'pending_approval' || waiting.has(row.id)).length,
    moved_approvals: new Set(requests.filter(row => rules.has(row.rule_id) && !ids.has(row.task_id) && db.tasks.some(task => task.id === row.task_id)).map(row => row.task_id)).size,
    too_large: false,
  };
  if (!project || args.p_expected_tasks !== found.tasks || args.p_expected_bugs !== found.bugs || found.pages || found.approvals || found.moved_approvals) return found;

  for (const task of tasks) sprintMockTaskChange(db, task, { ...task, sprint_id: null });
  for (const { issue } of bugs) demoIssues.delete(issue.id);
  // What the database does through ON DELETE CASCADE.
  for (const [name, rows] of Object.entries(db)) {
    if (name === 'projects') db[name] = rows.filter(row => row !== project);
    else if (name === 'tasks') db[name] = rows.filter(row => !ids.has(row.id));
    else if (name === 'approval_rules') db[name] = rows.filter(row => !rules.has(row.id));
    else if (rows.some(row => ids.has(row.task_id) || ids.has(row.depends_on_task_id))) db[name] = rows.filter(row => !ids.has(row.task_id) && !ids.has(row.depends_on_task_id));
  }
  (db.activity_logs ||= []).push({
    id: generateId('activity'), user_id: actor.id, action: 'delete_project', target_type: 'project', task_id: null, task_key: null,
    detail: args.p_detail ?? `${project.name} (${project.key})`, created_at: new Date().toISOString(),
  });
  return { ...found, deleted: true };
}
