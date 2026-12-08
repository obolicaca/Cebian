import type { Table } from 'dexie';
import { taskDb } from '@/lib/persistence/task-db';
import { isValidSessionId } from '@/lib/utils';
import { previewSchedule, matchesTaskUrl } from '@/lib/tasks/schedule';
import { TASK_BACKUP_RESYNC, type Task, type TaskInput, type TaskRun, type TaskRunInput } from '@/lib/tasks/types';
import type { RestoreStrategy } from '../types';

export interface TaskBackup {
  tasks: Task[];
  runs: TaskRun[];
  runInputs: TaskRunInput[];
  confirmations: { id: string; taskId: string }[];
}

export async function collectTasks(): Promise<TaskBackup> {
  const { tasks, runs, runInputs, confirmations } = taskDb;
  return taskDb.transaction('r', tasks, runs, runInputs, confirmations, async () => ({
    tasks: await tasks.toArray(),
    runs: await runs.toArray(),
    runInputs: await runInputs.toArray(),
    confirmations: await confirmations.toArray(),
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(new Date(value).getTime());
}

function hasRunSettings(value: Record<string, unknown>) {
  return typeof value.name === 'string' && isRecord(value.model) &&
    isId(value.model.provider) && isId(value.model.modelId) &&
    ['ask', 'assist', 'full'].some(policy => policy === value.approvalPolicy);
}

function isOptionalList(value: unknown, check: (record: Record<string, unknown>) => boolean) {
  return value === undefined || (Array.isArray(value) && value.every(row => isRecord(row) && check(row)));
}

function isTaskInput(value: unknown): value is TaskInput {
  if (!isRecord(value) || !hasRunSettings(value) || typeof value.instruction !== 'string' ||
      !isRecord(value.schedule) ||
      !isOptionalList(value.attachments, row => ['file', 'image', 'element', 'recording', 'folder']
        .some(type => type === row.type)) ||
      !isOptionalList(value.selectedSkills, row => isId(row.name) && isId(row.filePath)) ||
      !isOptionalList(value.slashPrompts, row => typeof row.name === 'string' && typeof row.body === 'string')) {
    return false;
  }
  const schedule = value.schedule;
  if (schedule.kind === 'url') {
    return typeof schedule.url === 'string' && ['exact', 'prefix'].some(match => schedule.match === match) &&
      matchesTaskUrl(schedule as TaskInput['schedule'], schedule.url);
  }
  if (typeof schedule.zone !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: schedule.zone });
    switch (schedule.kind) {
      case 'once':
        return isTime(schedule.when);
      case 'interval':
      case 'hourly':
      case 'daily':
      case 'weekly':
      case 'monthly':
      case 'cron':
        return previewSchedule(schedule as TaskInput['schedule'], Date.now(), 1).length === 1;
      default:
        return false;
    }
  } catch {
    return false;
  }
}

function hasUniqueKeys<T>(rows: T[], key: (row: T) => string) {
  return new Set(rows.map(key)).size === rows.length;
}

export function validateTasks(
  value: unknown, summary: { taskCount?: number; runCount?: number },
): value is TaskBackup {
  if (!isRecord(value)) return false;
  const { tasks, runs, runInputs, confirmations } = value;
  if (!Array.isArray(tasks) || tasks.length !== summary.taskCount ||
      !Array.isArray(runs) || runs.length !== summary.runCount ||
      !Array.isArray(runInputs) || !Array.isArray(confirmations)) return false;
  if (!tasks.every(row => isRecord(row) && isId(row.id) && isTime(row.createdAt) &&
      typeof row.enabled === 'boolean' && isTaskInput(row)) ||
      !runs.every(row => isRecord(row) && isId(row.id) && isId(row.taskId) &&
        (row.sessionId === undefined || (typeof row.sessionId === 'string' && isValidSessionId(row.sessionId))) &&
        hasRunSettings(row) && isTime(row.startedAt) &&
        ['manual', 'schedule', 'url'].some(trigger => trigger === row.trigger) &&
        ['running', 'waiting', 'success', 'failed', 'stopped', 'timeout', 'interrupted', 'skipped']
          .some(status => status === row.status))) return false;
  const runIds = new Set(runs.map(row => row.id));
  return runIds.size === runs.length && hasUniqueKeys(tasks, row => row.id) &&
    runInputs.every(row => isRecord(row) && isId(row.runId) && runIds.has(row.runId) && isTaskInput(row.input)) &&
    hasUniqueKeys(runInputs, row => row.runId) &&
    confirmations.every(row => isRecord(row) && isId(row.id) && isId(row.taskId)) &&
    hasUniqueKeys(confirmations, row => row.id);
}

async function missingRows<T>(table: Table<T, string>, rows: T[], key: (row: T) => string) {
  const existing = await table.bulkGet(rows.map(key));
  return rows.filter((_, index) => !existing[index]);
}

export async function assertTasksCanBeReplaced(): Promise<void> {
  if (await taskDb.runs.where('status').anyOf('running', 'waiting').count()) {
    throw new Error('Automatic task runs are active');
  }
}

export async function restoreTasks(data: TaskBackup, strategy: RestoreStrategy): Promise<void> {
  const { tasks, runs, runInputs, confirmations } = taskDb;
  const now = Date.now();
  const taskRows = data.tasks.map(task => {
    const nextAt = task.enabled ? previewSchedule(task.schedule, now, 1)[0] : undefined;
    return { ...task, nextAt, enabled: task.enabled && (task.schedule.kind === 'url' || nextAt !== undefined) };
  });
  const runRows = data.runs.map(({ permission: _permission, tabId: _tabId, ...run }): TaskRun =>
    run.status === 'running' || run.status === 'waiting'
      ? { ...run, status: 'interrupted', endedAt: now, backupInterrupted: true }
      : run,
  );

  await taskDb.transaction('rw', tasks, runs, runInputs, confirmations, async () => {
    if (strategy === 'replace') {
      await assertTasksCanBeReplaced();
      await tasks.clear();
      await runs.clear();
      await runInputs.clear();
      await confirmations.clear();
    }
    await tasks.bulkAdd(await missingRows(tasks, taskRows, row => row.id));
    const existingRuns = new Map((await runs.bulkGet(runRows.map(row => row.id)))
      .flatMap(row => row ? [[row.id, row] as const] : []));
    await runs.bulkPut(runRows.flatMap(row => {
      const local = existingRuns.get(row.id);
      if (!local) return [row];
      if (local.backupInterrupted && !row.backupInterrupted && local.taskId === row.taskId &&
          local.sessionId === row.sessionId && local.startedAt === row.startedAt) {
        return [{ ...row, unread: local.unread }];
      }
      return [];
    }));
    const incomingRuns = new Map(runRows.map(row => [row.id, row]));
    await runInputs.bulkAdd(await missingRows(runInputs, data.runInputs.filter(row => {
      const local = existingRuns.get(row.runId);
      const incoming = incomingRuns.get(row.runId);
      return !local || (local.taskId === incoming?.taskId && local.sessionId === incoming.sessionId);
    }), row => row.runId));
    await confirmations.bulkAdd(await missingRows(confirmations, data.confirmations, row => row.id));
  });
  const result = await chrome.runtime.sendMessage({ kind: TASK_BACKUP_RESYNC });
  if (!result?.ok) throw new Error(result?.error || 'Could not resync automatic task alarms');
}
