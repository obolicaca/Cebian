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

/** Prevent the scheduler from starting or changing tasks during an import. */
export async function withTaskBackupLock<T>(mode: 'shared' | 'exclusive', work: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks) return navigator.locks.request('cebian:task-backup', { mode }, work);
  return work();
}

export function activeTaskRunForSession(sessionId: string) {
  return taskDb.runs.where('sessionId').equals(sessionId)
    .filter(run => run.status === 'running' || run.status === 'waiting').first();
}

/** 老轮次的会话标题可能是指令摘要。手动改名优先，任务快照始终保留原名。 */
export function taskHistoryMeta<T extends { title: string; titleRenamed?: true }>(row: T, run?: TaskRun): T {
  return run ? { ...row, origin: 'task', title: row.titleRenamed ? row.title : run.name || row.title } : row;
}

export async function runsBySession() {
  const result = new Map<string, TaskRun>();
  for (const run of await taskDb.runs.orderBy('sessionId').toArray()) {
    if (run.sessionId && !result.has(run.sessionId)) result.set(run.sessionId, run);
  }
  return result;
}
