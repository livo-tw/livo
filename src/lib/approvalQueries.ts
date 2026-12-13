import { fetchBoardRows } from './boardQueries';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/integrations/supabase/types';
import { fromTable } from './supabaseQuery';

type DB = SupabaseClient<Database>;
const q = fromTable;

export interface ApprovalRule {
  id: string;
  project_id: string;
  from_status: string;
  to_status: string;
  is_active: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface ApprovalRuleStep {
  id: string;
  rule_id: string;
  step_order: number;
  approver_type: 'role' | 'user';
  approver_role: string | null;
  approver_user_id: string | null;
  allow_delegate: boolean;
  timeout_hours: number | null;
  timeout_action: 'remind' | 'auto_approve' | 'escalate' | null;
  created_at: string;
}

export interface ApprovalRequest {
  id: string;
  task_id: string;
  rule_id: string | null;
  requested_by: string;
  from_status: string;
  to_status: string;
  current_step: number;
  status: 'pending' | 'approved' | 'rejected' | 'returned' | 'cancelled';
  created_at: string;
  completed_at: string | null;
  version: number;
  steps_snapshot: import('./approval/core').ApprovalStepSnapshot[] | null;
  rule_snapshot?: Record<string, unknown> | null;
}

export interface ApprovalAction {
  id: string;
  request_id: string;
  step_order: number;
  action_by: string;
  action: 'approve' | 'reject' | 'return';
  comment: string | null;
  acted_at: string;
}

export const ruleQueries = {
  fetchByProject: (db: DB, projectId: string) =>
    fetchBoardRows<ApprovalRule>(options => q(db, 'approval_rules').select('*', options)
      .eq('project_id', projectId).eq('is_active', true), (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)),

  create: (db: DB, data: Omit<ApprovalRule, 'id' | 'created_at' | 'updated_at'>) =>
    q(db, 'approval_rules').insert(data).select().single(),

  update: (db: DB, id: string, data: Partial<ApprovalRule>) =>
    q(db, 'approval_rules')
      .update({ ...data, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single(),

  delete: (db: DB, id: string) =>
    q(db, 'approval_rules').delete().eq('id', id),

  fetchForTransition: (db: DB, projectId: string, fromStatus: string, toStatus: string) =>
    q(db, 'approval_rules')
      .select('*')
      .eq('project_id', projectId)
      .eq('from_status', fromStatus)
      .eq('to_status', toStatus)
      .eq('is_active', true)
      .maybeSingle(),
};

export const stepQueries = {
  fetchByRule: (db: DB, ruleId: string) =>
    fetchBoardRows<ApprovalRuleStep>(options => q(db, 'approval_rule_steps').select('*', options)
      .eq('rule_id', ruleId), (a, b) => a.step_order - b.step_order),

  upsertSteps: (db: DB, steps: Omit<ApprovalRuleStep, 'id' | 'created_at'>[]) =>
    q(db, 'approval_rule_steps')
      .upsert(steps, { onConflict: 'rule_id,step_order' })
      .select(),

  deleteByRule: (db: DB, ruleId: string) =>
    q(db, 'approval_rule_steps').delete().eq('rule_id', ruleId),
};

const newestRequest = (a: ApprovalRequest, b: ApprovalRequest) => Date.parse(b.created_at) - Date.parse(a.created_at);
const actionOrder = (a: ApprovalAction, b: ApprovalAction) => Date.parse(a.acted_at) - Date.parse(b.acted_at);
const fetchPending = (db: DB) => fetchBoardRows<ApprovalRequest>(options =>
  q(db, 'approval_requests').select('*', options).eq('status', 'pending'), newestRequest);

export const requestQueries = {
  fetchByTask: (db: DB, taskId: string) =>
    fetchBoardRows<ApprovalRequest>(options => q(db, 'approval_requests').select('*', options)
      .eq('task_id', taskId), newestRequest),
  fetchPending,
  // The caller filters by the current-step approver after RLS and pagination.
  fetchMyPending: (db: DB, _userId: string) => fetchPending(db),
};

export const actionQueries = {
  fetchByRequest: (db: DB, requestId: string) =>
    fetchBoardRows<ApprovalAction>(options => q(db, 'approval_actions').select('*', options)
      .eq('request_id', requestId), actionOrder),

  // Bound PostgREST URL size and avoid a parallel query per approval.
  async fetchByRequests(db: DB, requestIds: string[]) {
    const actions: ApprovalAction[] = [];
    for (let i = 0; i < requestIds.length; i += 40) {
      const ids = requestIds.slice(i, i + 40);
      const { data, error } = await fetchBoardRows<ApprovalAction>(options =>
        q(db, 'approval_actions').select('*', options).in('request_id', ids), actionOrder);
      if (error || !data) throw new Error('Approval action read failed');
      actions.push(...data);
    }
    return actions;
  },
};
