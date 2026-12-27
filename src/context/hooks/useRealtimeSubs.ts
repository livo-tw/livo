import type { CommentIndex } from '@/lib/commentQueries';
import type {
  Task, TaskDeployment, TaskSpec, TaskCheck, TaskTodo,
  TaskCustomFieldValue, TaskDependency, Project,
} from '@/types';
import { useHighFreqSubs, type HighFreqSubsDeps } from './useHighFreqSubs';
import { useConfigSubs } from './useConfigSubs';

interface RealtimeSubsDeps {
  setAllTasks: React.Dispatch<React.SetStateAction<Task[]>>;
  recordBoardTaskEvent: HighFreqSubsDeps['recordBoardTaskEvent'];
  setSelectedTask: (fn: (prev: Task | null) => Task | null) => void;
  setComments: React.Dispatch<React.SetStateAction<CommentIndex[]>>;
  setTaskSpecs: React.Dispatch<React.SetStateAction<TaskSpec[]>>;
  setTaskChecks: React.Dispatch<React.SetStateAction<TaskCheck[]>>;
  setTaskTodos: React.Dispatch<React.SetStateAction<TaskTodo[]>>;
  setDeployMap: React.Dispatch<React.SetStateAction<Map<string, TaskDeployment[]>>>;
  setCustomFieldValues: React.Dispatch<React.SetStateAction<TaskCustomFieldValue[]>>;
  setTaskDependencies: React.Dispatch<React.SetStateAction<TaskDependency[]>>;
  setAllProjects: React.Dispatch<React.SetStateAction<Project[]>>;
  forgetProject: (projectId: string) => void;
  refreshTags: () => Promise<void>;
  refreshCustomFields: () => Promise<void>;
  refreshTaskTemplates: () => Promise<void>;
  refreshSprints: (keepActiveState?: boolean) => Promise<void>;
  refreshTasks: () => Promise<void>;
  refreshUsers: () => Promise<void>;
  refreshStatuses: () => Promise<void>;
  refreshProductLines: () => Promise<void>;
  refreshFeatureToggles: () => Promise<void>;
}

export function useRealtimeSubs(deps: RealtimeSubsDeps) {
  useHighFreqSubs(deps);
  useConfigSubs(deps);
}
