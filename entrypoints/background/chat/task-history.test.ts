import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { listTaskHistory } from '@/hooks/useTaskHistory';
import { collectSessions } from '@/lib/backup/sources/sessions';
import { getSession, getTurnBookmarks, updateSessionPlacement } from '@/lib/persistence/db';
import { taskDb } from '@/lib/persistence/task-db';
import type { TaskRun } from '@/lib/tasks/types';
import { chatClientHandlers } from './client-handlers';
import { appendSessionMessage, sessionStore } from './session-store';
import { retainTaskRun } from '../tasks/scheduler';

vi.mock('@/lib/i18n', async original => ({
  ...await original<typeof import('@/lib/i18n')>(),
  t: (key: string) => key,
}));
const ids: string[] = [];
async function create(task = false) {
  const id = crypto.randomUUID();
  ids.push(id);
  await sessionStore.create({ id, title: 'Original instruction', model: 'm', provider: 'p',
    ...(task ? { origin: 'task' as const } : {}), userInstructions: '', thinkingLevel: 'off' });
  return id;
}
async function link(sessionId: string, status: TaskRun['status']) {
  const id = crypto.randomUUID();
  await taskDb.runs.add({ id, taskId: 'task', sessionId, status, name: 'Task at execution', startedAt: 1,
    model: { provider: 'p', modelId: 'm' }, approvalPolicy: 'ask', trigger: 'manual' });
  return id;
}
const port = { postMessage: vi.fn() } as unknown as chrome.runtime.Port;
afterEach(async () => {
  await taskDb.runs.clear();
  for (const id of ids.splice(0)) await sessionStore.delete(id);
  vi.clearAllMocks();
});

it('uses the same title in history and the chat, including after legacy rename and placement writes', async () => {
  const id = await create();
  const restored = await create(true);
  const ordinary = await create();
  const runId = await link(id, 'success');
  const before = await listTaskHistory();
  expect(before.sessions.map(s => s.id).sort()).toEqual([id, restored].sort());
  expect(before.runs.has(restored)).toBe(false);
  expect(before.sessions.find(s => s.id === id)?.title).toBe('Task at execution');
  expect((await sessionStore.open(id))?.record.title).toBe('Task at execution');
  expect((await sessionStore.list()).map(s => s.id)).toContain(ordinary);
  expect((await sessionStore.list()).map(s => s.id)).not.toContain(id);

  await chatClientHandlers.session_rename!(port, { type: 'session_rename', sessionId: id, title: 'Renamed session' });
  for (const placement of ['pinned', 'archived', null] as const) {
    await chatClientHandlers.session_set_placement!(port, { type: 'session_set_placement', sessionIds: [id], placement });
    const meta = (await listTaskHistory()).sessions.find(s => s.id === id)!;
    expect(meta.title).toBe('Renamed session');
    expect(!!meta.pinnedAt).toBe(placement === 'pinned');
    expect(!!meta.archivedAt).toBe(placement === 'archived');
  }
  expect((await sessionStore.open(id))?.record.title).toBe('Renamed session');
  expect((await taskDb.runs.get(runId))?.name).toBe('Task at execution');
});

it('rejects active and settling deletions before cleanup and processes completed siblings in the same batch', async () => {
  const running = await create(true), waiting = await create(), settling = await create(), done = await create();
  await link(running, 'running');
  await link(waiting, 'waiting');
  const release = retainTaskRun(await link(settling, 'stopped'));
  const doneRun = await link(done, 'success');
  try {
    await chatClientHandlers.session_delete!(port, { type: 'session_delete', sessionIds: [running, waiting, settling, done] });
    expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'session_write_failed', sessionIds: [running, waiting, settling] }));
    for (const id of [running, waiting, settling]) expect(await getSession(id)).toBeDefined();
    expect(await getSession(done)).toBeUndefined();
    expect((await taskDb.runs.get(doneRun))?.status).toBe('success');
    expect((await listTaskHistory()).runs.has(done)).toBe(false);
  } finally {
    release();
  }
  await chatClientHandlers.session_delete!(port, { type: 'session_delete', sessionIds: [settling] });
  expect(await getSession(settling)).toBeUndefined();
});

it('merges newer placement without replacing a newer transcript or reverting a later unarchive', async () => {
  const id = await create(true);
  const local = (await getSession(id))!;
  const archivedAt = Date.now() - 1000;
  const backup = {
    ...local, updatedAt: local.updatedAt, title: 'Old title', archivedAt, bookmarkedEntryIds: ['saved-turn'],
  };
  await sessionStore.applyAll([backup], 'merge');
  expect(await getSession(id)).toMatchObject({ title: local.title, archivedAt });
  expect(await getTurnBookmarks(id)).toEqual(['saved-turn']);

  await updateSessionPlacement([id], null);
  await sessionStore.applyAll([{ ...backup, updatedAt: local.updatedAt + 1 }], 'merge');
  expect((await getSession(id))?.archivedAt).toBeUndefined();
  expect((await getSession(id))?.title).toBe('Old title');
});

it('keeps local history when the same conversation diverged after a transfer', async () => {
  const runtime: { sendMessage(message: unknown): Promise<{ ok: boolean }> } = chrome.runtime;
  const flush = vi.spyOn(runtime, 'sendMessage').mockResolvedValue({ ok: true });
  const id = await create();
  try {
    const append = async (content: string) => {
      const loaded = (await sessionStore.open(id))!;
      await appendSessionMessage(loaded.tree, { role: 'user', content, timestamp: Date.now() });
    };
    const snapshot = async () => (await collectSessions()).find(row => row.id === id)!;
    await append('Shared message');
    const shared = await snapshot();
    await append('Only in the other browser');
    const incoming = await snapshot();
    await sessionStore.delete(id);
    await sessionStore.applyAll([shared], 'merge');
    await append('Keep this local message');

    const local = await snapshot();
    expect(await sessionStore.applyAll([{ ...incoming, updatedAt: local.updatedAt + 1 }], 'merge'))
      .toMatchObject({ skipped: 1 });
    expect((await snapshot()).messages).toEqual(local.messages);
  } finally {
    flush.mockRestore();
  }
});
