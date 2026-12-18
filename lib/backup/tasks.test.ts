import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { taskDb } from '@/lib/persistence/task-db';
import { vfs } from '@/lib/persistence/vfs';
import { TASK_BACKUP_RESYNC, type Task, type TaskInput, type TaskRun } from '@/lib/tasks/types';
import { packArchive, unpackArchive } from './archive';
import { createBackup } from './collect';
import { PAYLOAD_FILES } from './payload-format';
import { inspectBackup, restoreBackup } from './restore';

const options = { name: 'Tasks', description: '', includeWorkspaces: false };
const model = { provider: 'test', modelId: 'example' };
const input: TaskInput = {
  name: 'Scheduled task',
  instruction: 'Read the attached notes',
  schedule: { kind: 'interval', minutes: 10, anchor: Date.now() - 3_600_000, zone: 'UTC' },
  model,
  approvalPolicy: 'ask',
  attachments: [{ type: 'file', name: 'notes.txt', mimeType: 'text/plain', content: 'notes', size: 5 }],
};
const task: Task = { ...input, id: 'task', enabled: true, createdAt: 1, nextAt: 2 };
const run: TaskRun = {
  id: 'run', taskId: task.id, sessionId: '11111111-1111-4111-8111-111111111111',
  name: task.name, model, approvalPolicy: 'ask', trigger: 'schedule', status: 'success',
  startedAt: 2, endedAt: 3, result: 'Done',
};

beforeEach(() => {
  vi.spyOn(chrome.runtime, 'getManifest').mockReturnValue({ version: '1.11.0' } as chrome.runtime.Manifest);
});

afterEach(async () => {
  await Promise.all(taskDb.tables.map(table => table.clear()));
  vi.restoreAllMocks();
});

it('restores task definitions, run history and materials and keeps local records on repeated merges', async () => {
  const runtime: { sendMessage(message: unknown): Promise<{ ok: boolean }> } = chrome.runtime;
  const send = vi.spyOn(runtime, 'sendMessage').mockResolvedValue({ ok: true });
  await taskDb.tasks.add(task);
  await taskDb.runs.bulkAdd([run, {
    ...run, id: 'waiting', sessionId: undefined, status: 'waiting', tabId: 21,
    permission: { toolCallId: 'tool', deadline: Date.now() + 2000, title: 'Permission' },
  }]);
  await taskDb.runInputs.add({ runId: run.id, input });
  await taskDb.confirmations.add({ id: 'draft', taskId: task.id });
  const archive = await createBackup({ ...options, categories: ['tasks'] });
  expect(inspectBackup(archive).categories.tasks).toEqual({ included: true, taskCount: 1, runCount: 2 });
  await taskDb.runs.update('waiting', { status: 'success', result: 'Finished later', endedAt: Date.now() });
  const completedArchive = await createBackup({ ...options, categories: ['tasks'] });

  await Promise.all(taskDb.tables.map(table => table.clear()));
  await restoreBackup(archive, undefined, { categories: ['tasks'], strategy: 'merge' });
  expect(await taskDb.tasks.get(task.id)).toMatchObject({ ...task, nextAt: expect.any(Number) });
  expect((await taskDb.tasks.get(task.id))?.nextAt).toBeGreaterThan(Date.now());
  expect(await taskDb.runs.get(run.id)).toEqual(run);
  const waiting = await taskDb.runs.get('waiting');
  expect(waiting?.status).toBe('interrupted');
  expect(waiting?.permission).toBeUndefined();
  expect(waiting?.tabId).toBeUndefined();
  expect(await taskDb.runInputs.get(run.id)).toEqual({ runId: run.id, input });
  expect(await taskDb.confirmations.get('draft')).toEqual({ id: 'draft', taskId: task.id });
  expect(send).toHaveBeenCalledWith({ kind: TASK_BACKUP_RESYNC });

  await taskDb.tasks.update(task.id, { name: 'Local edit' });
  await taskDb.tasks.add({ ...task, id: 'local' });
  await restoreBackup(archive, undefined, { categories: ['tasks'], strategy: 'merge' });
  expect(await taskDb.tasks.count()).toBe(2);
  expect(await taskDb.runs.count()).toBe(2);
  expect((await taskDb.tasks.get(task.id))?.name).toBe('Local edit');
  await restoreBackup(completedArchive, undefined, { categories: ['tasks'], strategy: 'merge' });
  expect(await taskDb.runs.get('waiting')).toMatchObject({ status: 'success', result: 'Finished later' });
});

it('preserves local tasks when an older archive lacks tasks or a declared task payload is missing', async () => {
  const legacy = await unpackArchive(await createBackup({ ...options, categories: [] }));
  legacy.manifest.formatVersion = 1;
  const oldArchive = await packArchive(legacy);
  const archive = await unpackArchive(await createBackup({ ...options, categories: ['tasks'] }));
  delete archive.files[PAYLOAD_FILES.tasks];
  await taskDb.tasks.add(task);
  const replace = { categories: ['tasks'], strategy: 'replace' } as const;
  const plan = { ...replace, categories: [...replace.categories] };
  await restoreBackup(oldArchive, undefined, plan);
  await expect(restoreBackup(await packArchive(archive), undefined, plan))
    .rejects.toMatchObject({ code: 'corruptBackup' });
  expect(await taskDb.tasks.get(task.id)).toEqual(task);
});

it('validates task data and rejects replacing during a run before altering other categories', async () => {
  await taskDb.tasks.add(task);
  const backup = await createBackup({ ...options, categories: ['tasks', 'library'] });
  const plan = { strategy: 'replace', categories: ['tasks', 'library'] } satisfies Parameters<typeof restoreBackup>[2];
  const path = '/uploads/local-active-restore.txt';
  await vfs.writeFile(path, 'Keep this file');
  try {
    const damaged = await unpackArchive(backup);
    damaged.files[PAYLOAD_FILES.tasks] = new TextEncoder().encode(JSON.stringify({
      tasks: [{ ...task, attachments: {} }], runs: [], runInputs: [], confirmations: [],
    }));
    await expect(restoreBackup(await packArchive(damaged), undefined, plan)).rejects.toMatchObject({ code: 'corruptBackup' });
    expect(await vfs.readFile(path, 'utf8')).toBe('Keep this file');

    await taskDb.runs.add({ ...run, status: 'running' });
    await expect(restoreBackup(backup, undefined, plan)).rejects.toThrow('Automatic task runs are active');
    expect(await vfs.readFile(path, 'utf8')).toBe('Keep this file');
    expect(await taskDb.tasks.get(task.id)).toEqual(task);
  } finally {
    await vfs.unlink(path);
  }
});

it('支持仅备份任务规则（includeTaskRuns=false），并在导出阶段清理孤儿确认、过期一次性任务与运行态字段', async () => {
  const runtime: { sendMessage(message: unknown): Promise<{ ok: boolean }> } = chrome.runtime;
  vi.spyOn(runtime, 'sendMessage').mockResolvedValue({ ok: true });
  const expiredOnce: Task = {
    ...task,
    id: 'expired-once',
    schedule: { kind: 'once', when: Date.now() - 60_000, zone: 'UTC' },
    enabled: true,
    nextAt: Date.now() - 60_000,
  };
  await taskDb.tasks.bulkAdd([task, expiredOnce]);
  await taskDb.runs.add({
    ...run,
    id: 'live-run',
    status: 'waiting',
    tabId: 88,
    permission: { toolCallId: 'tc', deadline: Date.now() + 5000, title: 'Approve' },
  });
  await taskDb.runInputs.add({ runId: 'live-run', input });
  await taskDb.confirmations.bulkAdd([
    { id: 'valid-confirm', taskId: task.id },
    { id: 'orphan-confirm', taskId: 'deleted-task-id' },
  ]);

  // 1) 仅规则模式：不包含 runs / runInputs，清理孤儿确认与过期 once
  const rulesOnlyZip = await createBackup({ ...options, categories: ['tasks'], includeTaskRuns: false });
  expect(inspectBackup(rulesOnlyZip).categories.tasks).toEqual({
    included: true,
    taskCount: 2,
    runCount: 0,
    includesRuns: false,
  });
  const rulesBundle = await unpackArchive(rulesOnlyZip);
  const rulesData = JSON.parse(new TextDecoder().decode(rulesBundle.files[PAYLOAD_FILES.tasks]));
  expect(rulesData.runs).toEqual([]);
  expect(rulesData.runInputs).toEqual([]);
  expect(rulesData.confirmations).toEqual([{ id: 'valid-confirm', taskId: task.id }]);
  const exportedOnce = rulesData.tasks.find((item: Task) => item.id === 'expired-once');
  expect(exportedOnce.enabled).toBe(false);
  expect(exportedOnce.nextAt).toBeUndefined();

  // 2) 含运行记录模式：导出阶段即剥离 permission 与 tabId，waiting 转 interrupted + backupInterrupted
  const withRunsZip = await createBackup({ ...options, categories: ['tasks'], includeTaskRuns: true });
  const withRunsBundle = await unpackArchive(withRunsZip);
  const withRunsData = JSON.parse(new TextDecoder().decode(withRunsBundle.files[PAYLOAD_FILES.tasks]));
  expect(withRunsData.runs).toHaveLength(1);
  expect(withRunsData.runs[0].permission).toBeUndefined();
  expect(withRunsData.runs[0].tabId).toBeUndefined();
  expect(withRunsData.runs[0].status).toBe('interrupted');
  expect(withRunsData.runs[0].backupInterrupted).toBe(true);
  expect(withRunsData.confirmations).toEqual([{ id: 'valid-confirm', taskId: task.id }]);

  // 3) 仅规则包恢复往返：merge 保留本地已有运行记录且补入缺失规则；replace 清空本地运行记录仅留规则
  await taskDb.tasks.delete(task.id);
  await taskDb.runs.update('live-run', { status: 'success', endedAt: Date.now() });
  await restoreBackup(rulesOnlyZip, undefined, { categories: ['tasks'], strategy: 'merge' });
  expect(await taskDb.tasks.get(task.id)).toBeDefined();
  expect(await taskDb.runs.count()).toBe(1);

  await restoreBackup(rulesOnlyZip, undefined, { categories: ['tasks'], strategy: 'replace' });
  expect(await taskDb.tasks.count()).toBe(2);
  expect(await taskDb.runs.count()).toBe(0);
  expect(await taskDb.runInputs.count()).toBe(0);
  expect(await taskDb.confirmations.toArray()).toEqual([{ id: 'valid-confirm', taskId: task.id }]);
});
