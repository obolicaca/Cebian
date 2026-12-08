import 'fake-indexeddb/auto';
import { expect, test } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { sessionTreeDb } from '@/lib/persistence/db';
import { DexieSessionRepo } from '@/lib/persistence/session-tree';
import { buildTextPrefix } from '@/lib/agent/attachments';
import { taskDb } from '@/lib/persistence/task-db';
import { vfs } from '@/lib/persistence/vfs';
import {
  listLibraryFavorites, removeLibraryFavorite, saveConversationFavorite, saveFileFavorite, saveMessageFavorite, subscribeLibraryFavorites,
} from './favorites';

test('file favorites deduplicate, follow directory renames, and retain missing references', async () => {
  const original = '/uploads/favorites-test/notes.txt';
  const moved = '/uploads/favorites-moved/notes.txt';
  await vfs.writeFile(original, 'first');
  const [favorite, duplicate] = await Promise.all([
    saveFileFavorite(original), saveFileFavorite('/uploads//favorites-test/./notes.txt'),
  ]);
  expect(duplicate).toEqual(favorite);
  expect(favorite).toMatchObject({ kind: 'file', path: original, title: 'notes.txt' });

  await vfs.rename('/uploads/favorites-test', '/uploads/favorites-moved');
  await vfs.writeFile(moved, 'second');
  expect(await listLibraryFavorites()).toContainEqual({ ...favorite, path: moved });
  expect(await vfs.readFile(moved, 'utf8')).toBe('second');

  await vfs.unlink(moved);
  expect(await listLibraryFavorites()).toContainEqual({ ...favorite, path: moved });
  await vfs.writeFile(moved, 'third');
  const changed = new Promise<void>(resolve => {
    const unsubscribe = subscribeLibraryFavorites(() => { unsubscribe(); resolve(); });
  });
  await removeLibraryFavorite(favorite.id);
  await changed;
  expect(await listLibraryFavorites()).not.toContainEqual({ ...favorite, path: moved });
  expect(await vfs.readFile(moved, 'utf8')).toBe('third');
});

test('selected versions deduplicate by anchor set and keep independent attachment bytes', async () => {
  const sessionId = 'snapshot-selection';
  const path = '/workspaces/snapshot-selection/report.txt';
  await vfs.writeFile(path, 'original bytes');
  const selected: AgentMessage[] = [
    { role: 'user', content: [{ type: 'image', data: 'AAEC', mimeType: 'image/png' }], timestamp: 1 },
    {
      role: 'toolResult', toolCallId: 'call', toolName: 'fs_create_file', isError: false,
      content: [{ type: 'text', text: 'Created /workspaces/snapshot-selection/report.txt (14 bytes)' }],
      timestamp: 2,
    },
  ];
  const saved = await saveMessageFavorite({ sessionId, title: 'Selection', anchors: ['user', 'reply-2'], messages: selected });
  const duplicate = await saveMessageFavorite({
    sessionId, anchors: ['reply-2', 'user'], messages: [...selected].reverse(),
  });
  expect(duplicate).toEqual(saved);
  expect(saved).toMatchObject({ kind: 'messages', messages: selected, anchors: ['user', 'reply-2'] });
  const archived = saved.files?.[path];
  expect(archived).toBeDefined();
  const otherVersion = await saveMessageFavorite({
    sessionId, anchors: ['user', 'reply-1'], messages: selected,
  });
  expect(otherVersion.id).not.toBe(saved.id);
  await vfs.rm('/workspaces/snapshot-selection', { recursive: true });
  expect(await vfs.readFile(archived!, 'utf8')).toBe('original bytes');
  expect(await listLibraryFavorites()).toContainEqual(saved);
  await removeLibraryFavorite(saved.id);
  expect(await vfs.exists(archived!)).toBe(false);
  expect(await vfs.readFile(otherVersion.files![path], 'utf8')).toBe('original bytes');
  await removeLibraryFavorite(otherVersion.id);
});

test('a required snapshot file must exist before the favorite is published', async () => {
  const sessionId = 'snapshot-retry';
  const path = '/workspaces/snapshot-retry/a.html';
  const input = {
    sessionId, anchors: ['reply'],
    messages: [{
      role: 'toolResult', toolCallId: 'retry', toolName: 'fs_create_file', isError: false,
      content: [{ type: 'text', text: 'Created /workspaces/snapshot-retry/a.html (1 bytes)' }],
      timestamp: 1,
    }] satisfies AgentMessage[],
  };
  await expect(saveMessageFavorite(input)).rejects.toThrow();
  expect((await listLibraryFavorites()).some(favorite => favorite.sessionId === sessionId)).toBe(false);
  await vfs.writeFile(path, 'a');
  const favorite = await saveMessageFavorite(input);
  expect(await vfs.readFile(favorite.files![path], 'utf8')).toBe('a');
  await removeLibraryFavorite(favorite.id);
});

test('a conversation favorite preserves the active persisted branch and the task execution identity', async () => {
  const id = 'conversation-snapshot';
  const repo = new DexieSessionRepo(sessionTreeDb);
  const session = await repo.create({ id, title: 'Budget summary', origin: 'task' });
  const first = { role: 'user', content: 'first', timestamp: 1 } as const;
  const active = { role: 'user', content: 'active branch', timestamp: 3 } as const;
  const firstAnchor = await session.appendMessage(first);
  await session.appendMessage({ role: 'user', content: 'old branch', timestamp: 2 });
  await session.moveLane('main', firstAnchor);
  const activeAnchor = await session.appendMessage(active);
  await taskDb.runs.add({
    id: 'budget-run-2', taskId: 'budget', sessionId: id, name: 'Budget task',
    model: { provider: 'openai', modelId: 'example' }, approvalPolicy: 'ask',
    trigger: 'manual', status: 'success', startedAt: 1,
  });

  const favorite = await saveConversationFavorite(id);
  expect(favorite).toMatchObject({
    kind: 'conversation', title: 'Budget task', sessionId: id, runId: 'budget-run-2',
    anchors: [firstAnchor, activeAnchor], messages: [first, active],
  });
  await session.appendMessage({ role: 'user', content: 'after saving', timestamp: 4 });
  expect(await saveConversationFavorite(id)).toEqual(favorite);
  await repo.delete(await session.getMetadata());
  expect(await listLibraryFavorites()).toContainEqual(favorite);
  await removeLibraryFavorite(favorite.id);
});

test('a snapshot preserves folder attachments and recording HARs through workspace deletion', async () => {
  const sessionId = 'snapshot-attachments';
  const workspace = '/workspaces/snapshot-attachments';
  const folder = `${workspace}/uploads/research`;
  const harPath = 'recordings/example.har';
  await vfs.mkdir(`${folder}/empty`, { recursive: true });
  await vfs.writeFile(`${folder}/data.bin`, new Uint8Array([3, 11]));
  await vfs.writeFile(`${workspace}/${harPath}`, '{"log":{}}');
  const text = buildTextPrefix([
    { type: 'folder', name: 'research', fileCount: 1, workspacePath: 'uploads/research' },
    { type: 'recording', name: 'example.json', sizeBytes: 2, durationMs: 5, eventCount: 1, json: '{}', harPath },
  ]);
  const favorite = await saveMessageFavorite({
    sessionId, anchors: ['user'], messages: [{ role: 'user', timestamp: 1, content: text }],
  });
  await vfs.rm(workspace, { recursive: true });
  const archivedFolder = favorite.files![folder];
  expect(await vfs.readdir(archivedFolder)).toEqual(expect.arrayContaining(['data.bin', 'empty']));
  expect(await vfs.readFile(favorite.files![`${workspace}/${harPath}`], 'utf8')).toBe('{"log":{}}');
  await removeLibraryFavorite(favorite.id);
  expect(await vfs.exists(archivedFolder)).toBe(false);
});

test('favoriting a folder adds one removable reference without changing its contents', async () => {
  const path = '/uploads/project-favorite';
  await vfs.writeFile(`${path}/plan.md`, 'plan');
  const favorite = await saveFileFavorite(path);
  expect(favorite).toMatchObject({ kind: 'file', isDirectory: true, path });
  expect((await listLibraryFavorites()).filter(item => item.path?.startsWith(path))).toEqual([favorite]);
  await removeLibraryFavorite(favorite.id);
  expect(await vfs.readFile(`${path}/plan.md`, 'utf8')).toBe('plan');
});
