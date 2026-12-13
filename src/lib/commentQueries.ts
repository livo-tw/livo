import type { supabase } from '@/integrations/supabase/client';
import type { Comment } from '@/types';
import { fetchBoardRows } from './boardQueries';

type IndexRow = { id: string; task_id: string; user_id: string; created_at: string };
export function isCommentIndexRow(row: Record<string, unknown>): row is IndexRow {
  return typeof row.id === 'string' && typeof row.task_id === 'string'
    && typeof row.user_id === 'string' && typeof row.created_at === 'string';
}
export type CommentIndex = Pick<Comment, 'id' | 'taskId' | 'userId' | 'createdAt'>;

export function mapCommentIndex(row: IndexRow): CommentIndex {
  return { id: row.id, taskId: row.task_id, userId: row.user_id, createdAt: row.created_at };
}

// Member statistics and realtime invalidation only need identifiers and time.
export function fetchCommentIndex(db: typeof supabase) {
  return fetchBoardRows<IndexRow>(options => db.from('comments').select('id,task_id,user_id,created_at', options));
}

// Only the open task needs bodies and legacy attachment metadata. Keep the
// task predicate on every page and let the backend enforce RLS/workspace scope.
export function fetchComments(db: typeof supabase, taskId: string) {
  return fetchBoardRows(options => db.from('comments').select('*', options).eq('task_id', taskId));
}
