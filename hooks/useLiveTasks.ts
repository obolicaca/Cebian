import { useSyncExternalStore } from 'react';
import type { LiveTask } from '@/lib/agent/task-activity';

let tasks: LiveTask[] = [];
const listeners = new Set<() => void>();

function publishTasks(snapshot: LiveTask[]) {
  tasks = snapshot;
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}

function useLiveTasks() {
  return useSyncExternalStore(subscribe, () => tasks);
}

export { publishTasks, useLiveTasks };
