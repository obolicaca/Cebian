import Dexie, { type Table } from 'dexie';
import type { Task, TaskRun, TaskRunInput } from '@/lib/tasks/types';

class TaskDatabase extends Dexie {
  tasks!: Table<Task, string>;
  runs!: Table<TaskRun, string>;
  runInputs!: Table<TaskRunInput, string>;
  confirmations!: Table<{ id: string; taskId: string }, string>;
  navigation!: Table<{ tabId: number; url: string; suppressed?: boolean }, number>;

  constructor() {
    super('cebian-automatic-tasks');
    this.version(1).stores({
      tasks: 'id,createdAt,nextAt',
      runs: 'id,taskId,sessionId,startedAt,status',
      confirmations: 'id', navigation: 'tabId',
    });
    this.version(2).stores({ runInputs: 'runId' });
  }
}

export const taskDb = new TaskDatabase();

export function activeTaskRunForSession(sessionId: string) {
  return taskDb.runs.where('sessionId').equals(sessionId)
    .filter(run => run.status === 'running' || run.status === 'waiting').first();
}
