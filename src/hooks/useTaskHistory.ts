import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import type { Task } from '@/types';
import { taskBackgroundSearch } from '@/lib/viewUrl';

/**
 * An open task is a step in the browser history, so Back (and the Android back
 * button) closes it instead of leaving the app, and Forward opens it again.
 * The address bar identifies only the top card. Closing in the app restores
 * the background view without moving the history.
 */
export function useTaskHistory(selectedTask: Task | null, setSelectedTask: Dispatch<SetStateAction<Task | null>>, allTasks: Task[]) {
  const current = useRef(selectedTask); current.current = selectedTask;
  const tasks = useRef(allTasks); tasks.current = allTasks;
  const key = selectedTask ? selectedTask.taskKey || selectedTask.id : null;

  useEffect(() => {
    const url = new URL(window.location.href);
    const inUrl = url.searchParams.get('task');
    const state = window.history.state;
    if (key) {
      const previous = url.href;
      url.search = '';
      url.hash = '';
      url.searchParams.set('task', key);
      if (url.href === previous) return;
      const entry = { ...state, livoTask: key, livoBackground: taskBackgroundSearch() };
      if (inUrl === key) window.history.replaceState(entry, '', url);
      else window.history.pushState(entry, '', url);
    } else if (inUrl) {
      url.searchParams.delete('task');
      if (state?.livoTask === inUrl) {
        const { livoTask, livoBackground, ...rest } = state;
        if (!url.search) url.search = taskBackgroundSearch();
        window.history.replaceState(rest, '', url);
      } else window.history.replaceState(state, '', url);
    }
  }, [key]);

  useEffect(() => {
    const onPop = () => {
      const wanted = new URLSearchParams(window.location.search).get('task');
      const open = current.current;
      if (!wanted) { if (open) setSelectedTask(null); return; }
      if (open && (open.taskKey === wanted || open.id === wanted)) return;
      const found = tasks.current.find(task => task.taskKey === wanted || task.id === wanted);
      if (found) setSelectedTask(found);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [setSelectedTask]);
}
