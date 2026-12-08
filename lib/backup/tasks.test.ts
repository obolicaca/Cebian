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
