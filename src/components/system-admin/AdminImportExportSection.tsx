import { useEffect, useRef, useState } from 'react';
import type { Tables } from '@/integrations/supabase/types';
import { fetchBoardRows } from '@/lib/boardQueries';
import { useTranslation } from 'react-i18next';
import { Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { supabase } from '@/integrations/supabase/client';
import { logActivity } from '@/lib/activityLog';
import { toast } from 'sonner';
import type { FeatureName } from '@/lib/license';
import JiraImportCard from './JiraImportCard';

interface AdminImportExportSectionProps {
  currentMemberId: string;
  hasFeature: (feature: FeatureName) => boolean;
  refreshAll: () => Promise<unknown>;
}

function escCsv(val: string): string {
  if (!val) return '';
  if (val.includes(',') || val.includes('"') || val.includes('\n')) {
    return '"' + val.replace(/"/g, '""') + '"';
  }
  return val;
}

function stripHtml(html: string): string {
  if (!html) return '';
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function groupBy<T extends Record<string, unknown>>(arr: T[], key: string): Record<string, T[]> {
  const result: Record<string, T[]> = {};
  for (const item of arr) {
    const k = item[key] as string;
    if (!result[k]) result[k] = [];
    result[k].push(item);
  }
  return result;
}

async function readCsvTables() {
  const results = await Promise.all([
    fetchBoardRows<Tables<'tasks'>>(options => supabase.from('tasks').select('*', options)),
    fetchBoardRows<Tables<'members'>>(options => supabase.from('members').select('*', options)),
    fetchBoardRows<Tables<'projects'>>(options => supabase.from('projects').select('*', options)),
    fetchBoardRows<Tables<'statuses'>>(options => supabase.from('statuses').select('*', options)),
    fetchBoardRows<Tables<'sprints'>>(options => supabase.from('sprints').select('*', options)),
    fetchBoardRows<Tables<'comments'>>(options => supabase.from('comments').select('*', options)),
    fetchBoardRows<Tables<'task_specs'>>(options => supabase.from('task_specs').select('*', options)),
    fetchBoardRows<Tables<'task_checks'>>(options => supabase.from('task_checks').select('*', options)),
    fetchBoardRows<Tables<'task_todos'>>(options => supabase.from('task_todos').select('*', options)),
    fetchBoardRows<Tables<'task_deployments'>>(options => supabase.from('task_deployments').select('*', options)),
    fetchBoardRows<Tables<'status_logs'>>(options => supabase.from('status_logs').select('*', options)),
  ]);
  for (const result of results) {
    if (result.error || !result.data) throw new Error(result.error?.message || 'Incomplete export');
  }
  return results;
}

export async function readStableCsvTables() {
  // A CSV is generated under the caller's RLS scope, never with server
  // backup privileges. Detect drift across the independent browser requests.
  const snapshot = await readCsvTables();
  const check = await readCsvTables();
  for (const [i, { data }] of snapshot.entries()) {
    const current = check[i].data;
    if (!data || !current || data.length !== current.length ||
        data.some((row, index) => JSON.stringify(row) !== JSON.stringify(current[index]))) {
      throw new Error('Export changed during read');
    }
  }
  return snapshot;
}

const AdminImportExportSection = ({ currentMemberId, hasFeature, refreshAll }: AdminImportExportSectionProps) => {
  const { t } = useTranslation();
  const [exporting, setExporting] = useState(false);
  const identityVersion = useRef(0);
  useEffect(() => () => { identityVersion.current++; }, [currentMemberId]);

  const handleExport = async () => {
    try {
      setExporting(true);
      const identity = identityVersion.current;
      const [tasksRes, membersRes, projectsRes, statusesRes, sprintsRes, commentsRes, specsRes, checksRes, todosRes, deploysRes, statusLogsRes] = await readStableCsvTables();
      if (identity !== identityVersion.current) return;
      const tasks = tasksRes.data!.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      const members = membersRes.data!;
      const projects = projectsRes.data!;
      const statuses = statusesRes.data!;
      const sprints = sprintsRes.data!;
      const comments = commentsRes.data!.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      const specs = specsRes.data!;
      const checks = checksRes.data!.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
      const todos = todosRes.data!.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
      const deploys = deploysRes.data!;
      const statusLogs = statusLogsRes.data!.sort((a, b) => String(a.changed_at).localeCompare(String(b.changed_at)));

      const memberMap = Object.fromEntries(members.map(m => [m.id, m.name]));
      const projectMap = Object.fromEntries(projects.map(p => [p.id, p.name]));
      const statusMap = Object.fromEntries(statuses.map(s => [s.id, s.name]));
      const sprintMap = Object.fromEntries(sprints.map(s => [s.id, s.name]));

      const commentsByTask = groupBy(comments, 'task_id');
      const specsByTask = groupBy(specs, 'task_id');
      const checksByTask = groupBy(checks, 'task_id');
      const todosByTask = groupBy(todos, 'task_id');
      const deploysByTask = groupBy(deploys, 'task_id');
      const logsByTask = groupBy(statusLogs, 'task_id');

      const headers = [
        t('adminImportExport.csvHeaders.taskKey'), t('adminImportExport.csvHeaders.title'), t('adminImportExport.csvHeaders.project'), t('adminImportExport.csvHeaders.status'), t('adminImportExport.csvHeaders.priority'),
        t('adminImportExport.csvHeaders.assignee'), t('adminImportExport.csvHeaders.reviewer'), t('adminImportExport.csvHeaders.creator'), t('adminImportExport.csvHeaders.department'),
        t('adminImportExport.csvHeaders.createdAt'), t('adminImportExport.csvHeaders.startedAt'), t('adminImportExport.csvHeaders.dueDate'), t('adminImportExport.csvHeaders.completedAt'),
        t('adminImportExport.csvHeaders.sprint'), 'GitLab URL', t('adminImportExport.csvHeaders.sortOrder'),
        t('adminImportExport.csvHeaders.specBackground'), t('adminImportExport.csvHeaders.specRequirement'), t('adminImportExport.csvHeaders.specNotes'),
        t('adminImportExport.csvHeaders.checks'), t('adminImportExport.csvHeaders.todos'),
        t('adminImportExport.csvHeaders.deployments'), t('adminImportExport.csvHeaders.statusLogs'), t('adminImportExport.csvHeaders.comments'),
      ];

      const csvRows = [headers.join(',')];

      for (const t of tasks) {
        const taskComments = commentsByTask[t.id] || [];
        const taskSpecs = specsByTask[t.id] || [];
        const taskChecks = checksByTask[t.id] || [];
        const taskTodos = todosByTask[t.id] || [];
        const taskDeploys = deploysByTask[t.id] || [];
        const taskLogs = logsByTask[t.id] || [];

        const spec = taskSpecs[0];
        const checksStr = taskChecks.map(c => `${c.is_done ? '[✓]' : '[ ]'} ${c.text}`).join('\n');
        const todosStr = taskTodos.map(c => `${c.is_done ? '[✓]' : '[ ]'} ${c.text}`).join('\n');
        const deploysStr = taskDeploys.map(d => `${d.environment}: ${d.status}${d.deploy_date ? ' (' + d.deploy_date + ')' : ''}`).join('\n');
        const logsStr = taskLogs.map(l => {
          const from = l.from_status_id ? statusMap[l.from_status_id as string] || l.from_status_id : '(無)';
          const to = statusMap[l.to_status_id as string] || l.to_status_id;
          const by = memberMap[l.changed_by as string] || l.changed_by;
          return `${from} → ${to} (${by}, ${l.changed_at})`;
        }).join('\n');
        const commentsStr = taskComments.map(c => {
          const user = memberMap[c.user_id as string] || c.user_id;
          return `[${user} @ ${c.created_at}] ${stripHtml(c.content as string)}`;
        }).join('\n');

        csvRows.push([
          escCsv(t.task_key), escCsv(t.title),
          escCsv(projectMap[t.project_id] || t.project_id),
          escCsv(statusMap[t.status_id] || t.status_id),
          escCsv(t.priority),
          escCsv(memberMap[t.assignee_id || ''] || ''),
          escCsv(memberMap[t.reviewer_id || ''] || ''),
          escCsv(memberMap[t.creator_id] || ''),
          escCsv(t.department || ''),
          escCsv(t.created_at || ''), escCsv(t.started_at || ''),
          escCsv(t.due_date || ''), escCsv(t.completed_at || ''),
          escCsv(sprintMap[t.sprint_id || ''] || ''),
          escCsv(t.gitlab_url || ''), escCsv(String(t.sort_order)),
          escCsv((spec as Record<string, unknown>)?.background as string || ''),
          escCsv(stripHtml((spec as Record<string, unknown>)?.requirement as string || '')),
          escCsv(stripHtml((spec as Record<string, unknown>)?.notes as string || '')),
          escCsv(checksStr), escCsv(todosStr),
          escCsv(deploysStr), escCsv(logsStr), escCsv(commentsStr),
        ].join(','));
      }

      const csvContent = '\uFEFF' + csvRows.join('\n');
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const now = new Date();
      a.href = url;
      a.download = `export_${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success(t('adminImportExport.exportSuccess', { count: tasks.length }));
      if (currentMemberId) {
        await logActivity(currentMemberId, 'export_csv', t('activityLog.exportCsv', { count: tasks.length }), undefined, undefined, 'system');
      }
    } catch (err: unknown) {
      toast.error(t('adminImportExport.exportError') + ' ' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-4">
      <h2 className="text-base font-semibold text-foreground flex items-center gap-2 border-b border-border pb-2">
        <Download size={18} className="text-primary" />
        {t('adminImportExport.sectionTitle')}
      </h2>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Importer is always visible. Professional callers get the real (destructive) import
            after a preview; non-professional callers get the preview only (worker writes nothing). */}
        <JiraImportCard currentMemberId={currentMemberId} isPro={hasFeature('jira-import')} refreshAll={refreshAll} />

        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-lg">
              <Download size={20} className="text-primary" />
              {t('adminImportExport.exportTitle')}
            </CardTitle>
            <CardDescription>{t('adminImportExport.exportDesc')}</CardDescription>
            <p className="text-sm text-muted-foreground">{t('commentAttachments.backupCoverage')}</p>
          </CardHeader>
          <CardContent>
            <Button onClick={handleExport} disabled={exporting} variant="outline" className="gap-2">
              <Download size={16} />
              {exporting ? t('adminImportExport.exporting') : t('adminImportExport.exportButton')}
            </Button>
          </CardContent>
        </Card>
      </div>
    </div>
  );
};

export default AdminImportExportSection;
