import { useEffect, useState } from 'react';
import { liveQuery } from 'dexie';
import { taskDb } from '@/lib/persistence/task-db';
import type { Task, TaskRun } from '@/lib/tasks/types';

const listTasks = () => taskDb.tasks.orderBy('createdAt').reverse().toArray();
const listActiveRuns = () => taskDb.runs.where('status').anyOf('running', 'waiting').toArray();
const listRuns = () => taskDb.runs.orderBy('startedAt').reverse().toArray();
function useRows<T>(query: () => Promise<T[]>): T[] {
  const [rows, setRows] = useState<T[]>([]);
  useEffect(() => {
    const subscription = liveQuery(query).subscribe({ next: setRows, error: console.error });
    return () => subscription.unsubscribe();
  }, [query]);
  return rows;
}
export const useTaskList = () => useRows<Task>(listTasks);
export const useActiveTaskRuns = () => useRows<TaskRun>(listActiveRuns);
export const useTaskRuns = () => useRows<TaskRun>(listRuns);
