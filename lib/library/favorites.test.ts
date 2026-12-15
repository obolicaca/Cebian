import 'fake-indexeddb/auto';
import { expect, test, vi } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { sessionTreeDb } from '@/lib/persistence/db';
import { DexieSessionRepo } from '@/lib/persistence/session-tree';
import { buildTextPrefix } from '@/lib/agent/attachments';
import { taskDb } from '@/lib/persistence/task-db';
import { vfs } from '@/lib/persistence/vfs';
import {
  listWebFavorites, restoreLibraryFavorites, restoreWebFavorite, saveSnippetFavorite, saveWebFavorite, webFavoriteUrl,
  listLibraryFavorites, removeLibraryFavorite, saveConversationFavorite, saveFileFavorite, saveMessageFavorite, subscribeLibraryFavorites,
} from './favorites';

test('网页书签只接受不含凭据的 HTTP(S)，规范化后保留查询串和锚点', () => {
  expect(webFavoriteUrl(' HTTPS://Example.ORG:443/x/../a?q=a%20b&k=2#part ')).toBe('https://example.org/a?q=a%20b&k=2#part');
  expect(webFavoriteUrl('http://EXAMPLE.org:80')).toBe('http://example.org/');
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/plain,x', 'chrome://settings',
    'https://user@example.org', 'http://:password@example.org', '//example.org', 'invalid']) {
    expect(webFavoriteUrl(url)).toBeUndefined();
  }
});

test('网页书签无需来源会话，按完整网址并发去重、独立列出，删除后可重新保存', async () => {
  const url = 'https://example.org/a?q=1#x';
  const input = { url, title: 'Page', sessionId: 'deleted-session' };
  const snippet = await saveSnippetFavorite({ text: 'selection', source: { kind: 'web', url, title: 'Page' } });
  const changed = vi.fn();
  const unsubscribe = subscribeLibraryFavorites(changed);
  try {
    await expect(saveWebFavorite({ ...input, url: 'https://me:secret@example.org' })).rejects.toThrow();
    await expect(saveWebFavorite({ ...input, sessionId: '../bad' })).rejects.toThrow();
    const [first, same] = await Promise.all([
      saveWebFavorite({ ...input, url: 'https://EXAMPLE.org:443/a?q=1#x' }),
      saveWebFavorite({ url, title: 'Different' }),
    ]);
    expect(first).toEqual({ ...input, kind: 'web', id: expect.any(String), savedAt: expect.any(Number) });
    expect(same).toEqual(first);
    expect(changed).toHaveBeenCalled();
    expect(await listWebFavorites()).toEqual([first]);
    expect(await listLibraryFavorites()).toContainEqual(first);
    changed.mockClear();
    await removeLibraryFavorite(first.id);
    expect(changed).toHaveBeenCalled();
    expect(await listWebFavorites()).toEqual([]);
    changed.mockClear();
    const undo = await restoreWebFavorite(first);
    expect(undo).toEqual(first);
    expect(await listWebFavorites()).toEqual([first]);
    expect(changed).toHaveBeenCalled();
    await saveWebFavorite({ url: url.replace('#x', '#y'), title: 'Another anchor' });
    await saveWebFavorite({ url: url.replace('q=1', 'q=2'), title: 'Another query' });
    expect(await listWebFavorites()).toHaveLength(3);
    await removeLibraryFavorite(first.id);
    const replacement = await saveWebFavorite({ url, title: 'New bookmark' });
    expect(await restoreWebFavorite(first)).toEqual(replacement);
    expect(await listWebFavorites()).toHaveLength(3);
  } finally {
    unsubscribe();
    for (const item of await listWebFavorites()) await removeLibraryFavorite(item.id);
    await removeLibraryFavorite(snippet.id);
  }
});

test('直接恢复网页书签也校验来源并规范网址，拒绝异常记录时不清空本地数据', async () => {
  const saved = await saveWebFavorite({ url: 'https://example.org/', title: 'Page' });
  try {
    const favorite = { ...saved, url: 'https://EXAMPLE.org:443' };
    await restoreLibraryFavorites([{ favorite, assets: {} }], {}, 'replace');
    expect(await listWebFavorites()).toEqual([saved]);
    await expect(restoreLibraryFavorites([
      { favorite: { ...favorite, sessionId: '../bad' }, assets: {} },
    ], {}, 'replace')).rejects.toThrow();
    expect(await listWebFavorites()).toEqual([saved]);
  } finally {
    await removeLibraryFavorite(saved.id);
  }
});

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
