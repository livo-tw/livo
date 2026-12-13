import { createContext, useContext, type Dispatch, type SetStateAction } from 'react';
import type { SubtaskCreateValues } from '@/lib/taskWork/subtaskDefaults';
import type { Task, Status, Tag, TaskSpec, TaskCheck, TaskTodo, Comment, StatusLog, CustomField, TaskCustomFieldValue, TaskTemplate, TaskDependency } from '@/types';

export type TaskStatusSnapshot = Pick<Task, 'projectId' | 'statusId' | 'startedAt' | 'completedAt'>;

export interface TaskContextType {
  allTasks: Task[];
  setAllTasks: Dispatch<SetStateAction<Task[]>>;
  statuses: Status[];
  tags: Tag[];
  taskSpecs: TaskSpec[];
  taskChecks: TaskCheck[];
  taskTodos: TaskTodo[];
  comments: Pick<Comment, 'id' | 'userId' | 'taskId' | 'createdAt'>[];
  statusLogs: StatusLog[];
  refreshTasks: () => Promise<void>;
  refreshComments: () => Promise<void>;
  refreshStatusLogs: () => Promise<void>;
  refreshTaskSpecs: () => Promise<void>;
  refreshTaskChecks: () => Promise<void>;
  refreshTaskTodos: () => Promise<void>;
  refreshStatuses: () => Promise<void>;
  refreshTags: () => Promise<void>;
  updateTaskInDb: (taskId: string, updates: Partial<Task>, expectedStatus?: TaskStatusSnapshot) => Promise<boolean | void>;
  /** The confirmed task, or null for a rejected insert or a superseded session. */
  createTaskInDb: (task: Task, attempt: { recovering: boolean; isCurrent: () => boolean }) => Promise<Task | null>;
  createSubtask: (parentTaskId: string, title: string, projectId: string, statusId: string, parentTaskOverride?: Task, values?: SubtaskCreateValues) => Promise<Task | null>;
  customFields: CustomField[];
  customFieldValues: TaskCustomFieldValue[];
  refreshCustomFields: () => Promise<void>;
  refreshCustomFieldValues: () => Promise<void>;
  createCustomField: (field: Omit<CustomField, 'id' | 'createdAt'>) => Promise<CustomField | null>;
  updateCustomField: (fieldId: string, updates: Partial<CustomField>, requirement?: { projectId: string; active: () => boolean }) => Promise<void>;
  deleteCustomField: (fieldId: string) => Promise<void>;
  upsertCustomFieldValue: (taskId: string, fieldId: string, value: Partial<TaskCustomFieldValue>) => Promise<void>;
  taskTemplates: TaskTemplate[];
  refreshTaskTemplates: () => Promise<void>;
  createTaskTemplate: (template: Omit<TaskTemplate, 'id' | 'createdAt' | 'updatedAt'>) => Promise<TaskTemplate | null>;
  updateTaskTemplate: (templateId: string, updates: Partial<TaskTemplate>) => Promise<void>;
  deleteTaskTemplate: (templateId: string) => Promise<void>;
  taskDependencies: TaskDependency[];
  refreshTaskDependencies: () => Promise<void>;
  addTaskDependency: (taskId: string, dependsOnTaskId: string) => Promise<boolean>;
  removeTaskDependency: (dependencyId: string) => Promise<void>;
}

export const TaskContext = createContext<TaskContextType | null>(null);

export function useTaskContext(): TaskContextType;
export function useTaskContext(optional: boolean): TaskContextType | null;
export function useTaskContext(optional = false) {
  const ctx = useContext(TaskContext);
  if (!ctx && !optional) throw new Error('useTaskContext must be used within AppProvider');
  return ctx;
}
