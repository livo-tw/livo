import { createContext, useContext } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { Task, Project } from '@/types';
import type { FeatureKey, FeatureToggles } from '@/lib/featureToggles';

export type ViewType = 'deployment-queue' | 'releases' | 'qa' | 'my-qa' | 'knowledge-base' | 'board' | 'backlog' | 'dashboard' | 'gantt' | 'all-list' | 'my-tasks' | 'work-report' | 'status-manage' | 'member-manage' | 'team-manage' | 'team-intro' | 'system-admin' | 'activity-log' | 'my-settings' | 'team-settings' | 'template-manage' | 'integrations' | 'approvals';
export type TaskDisplayMode = 'modal' | 'side' | 'page';
export type CreateTaskSeed = { parentTaskId: string; title: string };

export interface RequiredFieldsConfig {
  title: boolean;
  project: boolean;
  status: boolean;
  priority: boolean;
  assignee: boolean;
  reviewer: boolean;
  dueDate: boolean;
  startDate: boolean;
  tags: boolean;
  background: boolean;
  requirement: boolean;
  notes: boolean;
  checks: boolean;
  todos: boolean;
  gitlabUrl: boolean;
  deployments: boolean;
}

export const DEFAULT_REQUIRED_FIELDS: RequiredFieldsConfig = {
  title: true,
  project: true,
  status: false,
  priority: false,
  assignee: false,
  reviewer: false,
  dueDate: true,
  startDate: false,
  tags: false,
  background: false,
  requirement: false,
  notes: false,
  checks: false,
  todos: false,
  gitlabUrl: false,
  deployments: false,
};

export interface UIContextType {
  featureToggles: FeatureToggles;
  approvalsEnabled: boolean;
  featureTogglesReady: boolean;
  featureTogglesError: string | null;
  refreshFeatureToggles: () => Promise<void>;
  saveFeatureToggle: (key: FeatureKey, enabled: boolean) => Promise<void>;
  currentView: ViewType;
  setCurrentView: (v: ViewType, onAccepted?: () => void) => void;
  selectedTask: Task | null;
  setSelectedTask: Dispatch<SetStateAction<Task | null>>;
  standupMode: boolean;
  setStandupMode: (v: boolean) => void;
  standupUserId: string | null;
  setStandupUserId: (id: string | null) => void;
  showCreateProject: boolean;
  setShowCreateProject: (v: boolean) => void;
  showCreateTask: boolean;
  setShowCreateTask: (v: boolean) => void;
  createTaskSeed: CreateTaskSeed | null;
  openCreateSubtask: (parentTaskId: string, title?: string) => boolean;
  editingProject: Project | null;
  setEditingProject: (p: Project | null) => void;
  taskDisplayMode: TaskDisplayMode;
  setTaskDisplayMode: (m: TaskDisplayMode) => void;
  requiredFields: RequiredFieldsConfig;
  setRequiredFields: (fields: RequiredFieldsConfig) => void;
  saveRequiredFields: (fields: RequiredFieldsConfig, before?: RequiredFieldsConfig, active?: () => boolean) => Promise<RequiredFieldsConfig>;
  isLoading: boolean;
}

export const UIContext = createContext<UIContextType | null>(null);

export const useUIContext = () => {
  const ctx = useContext(UIContext);
  if (!ctx) throw new Error('useUIContext must be used within AppProvider');
  return ctx;
};
