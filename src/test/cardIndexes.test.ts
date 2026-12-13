// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { cardTasks, cardDependencies, cardFieldValues } from '@/lib/cardIndexes';
import type { Task, TaskDependency, TaskCustomFieldValue } from '@/types';

describe('card indexes', () => {
  it('groups only this snapshot, preserves API order and invalidates per immutable replacement', () => {
    const tasks = [{ id: 't' }, { id: 'child2', parentTaskId: 't' }, { id: 'child1', parentTaskId: 't' }] as Task[];
    const index = cardTasks(tasks);
    expect(index).toBe(cardTasks(tasks));
    expect(index.children.get('t')).toEqual(tasks.slice(1));
    expect(index.byId.get('child1')).toBe(tasks[2]);
    const changed = cardTasks([{ id: 't', title: 'other workspace' } as Task]);
    expect(changed.children.has('t')).toBe(false);
    expect(changed.byId.get('t')?.title).toBe('other workspace');
  });

  it('retains first-value semantics and places dependencies only on the correct card', () => {
    const links = [{ taskId: 'y' }, { taskId: 'x' }, { taskId: 'y' }] as TaskDependency[];
    expect(cardDependencies(links).get('y')).toEqual([links[0], links[2]]);
    const rows = [{ taskId: 'x', fieldId: 'f' }, { taskId: 'y', fieldId: 'f' }, { taskId: 'x', fieldId: 'f' }] as TaskCustomFieldValue[];
    expect(cardFieldValues(rows).get('x')?.get('f')).toBe(rows[0]);
  });
});
