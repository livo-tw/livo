import type { Task, TaskDependency, TaskCustomFieldValue, User, Status, Tag } from '@/types';
import { sortUsersByDept } from '@/lib/department';

// The providers publish immutable arrays. Cache each index by that array, never by
// task/workspace ID. Unmounted workspaces therefore have no strong references here.
function bySnapshot<T, Index>(make: (rows: readonly T[]) => Index) {
  const cache = new WeakMap<readonly T[], Index>();
  return (rows: readonly T[]): Index => {
    const current = cache.get(rows);
    if (current !== undefined) return current;
    const index = make(rows);
    cache.set(rows, index);
    return index;
  };
}

function group<T>(rows: readonly T[], key: (row: T) => string | undefined): ReadonlyMap<string, readonly T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (!id) continue;
    const existing = groups.get(id);
    if (existing) existing.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

function byId<T extends { id: string }>(rows: readonly T[]): ReadonlyMap<string, T> {
  return new Map(rows.map(row => [row.id, row]));
}

export const cardTasks = bySnapshot((rows: readonly Task[]) => ({
  byId: byId(rows),
  children: group(rows, row => row.parentTaskId),
}));
export const cardDependencies = bySnapshot((rows: readonly TaskDependency[]) => group(rows, row => row.taskId));
export const cardStatuses = bySnapshot((rows: readonly Status[]) => byId(rows));
export const cardTags = bySnapshot((rows: readonly Tag[]) => byId(rows));
export const cardUsers = bySnapshot((rows: readonly User[]) => ({
  byId: byId(rows),
  active: sortUsersByDept(rows.filter(user => user.isActive)),
}));

export const cardFieldValues = bySnapshot((rows: readonly TaskCustomFieldValue[]) => {
  const tasks = new Map<string, Map<string, TaskCustomFieldValue>>();
  for (const row of rows) {
    let fields = tasks.get(row.taskId);
    if (!fields) {
      fields = new Map();
      tasks.set(row.taskId, fields);
    }
    if (!fields.has(row.fieldId)) fields.set(row.fieldId, row);
  }
  return tasks;
});
