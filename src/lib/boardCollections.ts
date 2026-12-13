import type { CustomFieldRow, TagRow, TaskDependencyRow, TaskTemplateRow } from '@/context/mappers';
import type { Tables } from '@/integrations/supabase/types';
import { supabase } from '@/integrations/supabase/client';
import { fetchBoardRows } from '@/lib/boardQueries';
import { fetchCommentIndex } from '@/lib/commentQueries';
import { fromTable } from '@/lib/supabaseQuery';

const byOrder = (a: { sort_order: number }, b: { sort_order: number }) => a.sort_order - b.sort_order;
const newest = (a: { created_at: string }, b: { created_at: string }) => Date.parse(b.created_at) - Date.parse(a.created_at);

// Every startup and later refresh uses the same reader. Page by the unique key,
// then apply the display order once across the full set (ties keep key order).
export const boardCollections = {
  members: () => fetchBoardRows(options => supabase.from('members').select('*', options)),
  statuses: () => fetchBoardRows<Tables<'statuses'>>(options => supabase.from('statuses').select('*', options), byOrder),
  product_lines: () => fetchBoardRows<Tables<'product_lines'>>(options => supabase.from('product_lines').select('*', options), byOrder),
  projects: () => fetchBoardRows(options => supabase.from('projects').select('*', options)),
  tags: () => fetchBoardRows<TagRow>(options => fromTable(supabase, 'tags').select('*', options)),
  task_specs: () => fetchBoardRows(options => supabase.from('task_specs').select('*', options)),
  task_checks: () => fetchBoardRows<Tables<'task_checks'>>(options => supabase.from('task_checks').select('*', options), byOrder),
  task_todos: () => fetchBoardRows<Tables<'task_todos'>>(options => supabase.from('task_todos').select('*', options), byOrder),
  comments: () => fetchCommentIndex(supabase),
  status_logs: () => fetchBoardRows(options => supabase.from('status_logs').select('*', options)),
  custom_fields: () => fetchBoardRows<CustomFieldRow>(options => fromTable(supabase, 'custom_fields').select('*', options), byOrder),
  task_custom_field_values: () => fetchBoardRows(options => supabase.from('task_custom_field_values').select('*', options)),
  task_templates: () => fetchBoardRows<TaskTemplateRow>(options => fromTable(supabase, 'task_templates').select('*', options), newest),
  task_dependencies: () => fetchBoardRows<TaskDependencyRow>(options => fromTable(supabase, 'task_dependencies').select('*', options)),
};
