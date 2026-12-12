import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useState } from 'react';
import type { Task } from '@/types';
import { useTaskHistory } from '@/hooks/useTaskHistory';
import { clearOtherViewParams, viewParams } from '@/lib/viewUrl';

const tasks = [{ id: 't1', taskKey: 'APP-1', title: 'One' }, { id: 't2', taskKey: 'APP-2', title: 'Two' }] as Task[];
const setup = () => renderHook(() => { const [task, setTask] = useState<Task | null>(null); useTaskHistory(task, setTask, tasks); return { task, setTask }; });
const param = () => new URLSearchParams(window.location.search).get('task');
const goTo = (search: string) => act(() => { window.history.replaceState(null, '', `/demo/${search}`); window.dispatchEvent(new PopStateEvent('popstate')); });
afterEach(() => window.history.replaceState(null, '', '/'));

describe('an open task in the browser history', () => {
  it('adds an entry when a task opens, so Back closes it and Forward opens it again', () => {
    window.history.replaceState(null, '', '/demo/?kb=page-1');
    const { result } = setup();
    const before = window.history.length;
    act(() => result.current.setTask(tasks[0]));
    expect(param()).toBe('APP-1');
    expect(window.history.length).toBe(before + 1);
    expect(window.location.search).toBe('?task=APP-1');
    expect(viewParams().get('kb')).toBe('page-1');
    goTo('?kb=page-1');
    expect(result.current.task).toBeNull();
    goTo('?kb=page-1&task=APP-2');
    expect(result.current.task?.id).toBe('t2');
  });

  it.each(['qa=issue-1', 'kb=page-1&anchor=summary', 'release=batch-1'])('keeps %s out of the copied URL and restores it on close, Back and Forward', background => {
    window.history.replaceState({ idx: 3 }, '', `/demo/?${background}&utm_source=test#section`);
    const { result } = setup();
    act(() => result.current.setTask(tasks[0]));
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/demo/?task=APP-1');
    const entry = window.history.state;
    expect(entry.livoBackground).toBe(background);
    goTo(`?${background}`);
    expect(result.current.task).toBeNull();
    act(() => {
      window.history.replaceState(entry, '', '/demo/?task=APP-1');
      window.dispatchEvent(new PopStateEvent('popstate', { state: entry }));
    });
    expect(result.current.task?.id).toBe('t1');
    expect(viewParams().toString()).toBe(background);
    act(() => result.current.setTask(tasks[1]));
    expect(window.location.search).toBe('?task=APP-2');
    act(() => result.current.setTask(null));
    expect(window.location.search).toBe('?' + background);
    expect(window.history.state).toEqual({ idx: 3 });
  });

  it('does not restore a stale issue after switching away or carry arbitrary query data', () => {
    window.history.replaceState({}, '', '/?qa=old&qaCreate=1&knowledge=receipt&extra=ignored#section');
    const { result } = setup();
    act(() => result.current.setTask(tasks[0]));
    expect(window.history.state.livoBackground).toBe('qa=old');
    clearOtherViewParams('my-tasks');
    act(() => result.current.setTask(null));
    expect(window.location.search + window.location.hash).toBe('');
  });

  it('closing in the app only removes the parameter', () => {
    window.history.replaceState(null, '', '/demo/');
    const { result } = setup();
    act(() => result.current.setTask(tasks[0]));
    const length = window.history.length;
    act(() => result.current.setTask(null));
    expect(param()).toBeNull();
    expect(window.history.length).toBe(length);
  });

  it('ignores a history entry for a task that no longer exists', () => {
    window.history.replaceState(null, '', '/demo/');
    const { result } = setup();
    goTo('?task=GONE-9');
    expect(result.current.task).toBeNull();
  });
});
