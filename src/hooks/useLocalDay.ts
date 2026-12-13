import { useSyncExternalStore } from 'react';

// One local midnight timer for the entire board. Recalculate after sleep or a
// timezone change. setHours(24) follows the local calendar across DST.
const subscribers = new Set<() => void>();
let timer: ReturnType<typeof setTimeout>;
let day = 0;

function localMidnight() {
  return new Date().setHours(0, 0, 0, 0);
}

function refresh() {
  clearTimeout(timer);
  const now = new Date();
  const next = new Date(now).setHours(24, 0, 0, 0);
  timer = setTimeout(refresh, Math.max(1, next - now.getTime()));
  const current = localMidnight();
  if (day === current) return;
  day = current;
  subscribers.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  if (!subscribers.size) {
    refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
  }
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
    if (!subscribers.size) {
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    }
  };
}

function snapshot() {
  return subscribers.size ? day : localMidnight();
}

export function useLocalDay() {
  return useSyncExternalStore(subscribe, snapshot, localMidnight);
}
