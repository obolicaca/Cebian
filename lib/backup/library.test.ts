import 'fake-indexeddb/auto';
import { beforeEach, expect, test, vi } from 'vitest';
import { createBackup } from './collect';
import { inspectBackup, restoreBackup } from './restore';
import type { RestorePlan } from './types';
import { packArchive, unpackArchive } from './archive';
import { PAYLOAD_FILES } from './payload-format';
import {
  listLibraryFavorites, removeLibraryFavorite, saveFileFavorite, saveMessageFavorite,
  listWebFavorites, saveWebFavorite,
} from '@/lib/library/favorites';
import { vfs } from '@/lib/persistence/vfs';

const options = { name: 'Library', description: '', includeWorkspaces: false } as const;
const replace: RestorePlan = { strategy: 'replace', categories: ['library'] };

beforeEach(() => {
  vi.spyOn(chrome.runtime, 'getManifest').mockReturnValue({ version: '1.11.0' } as chrome.runtime.Manifest);
});

test('网页书签可独立恢复，合并按网址保留本地数据，危险备份不能覆盖现有收藏', async () => {
  const saved = await saveWebFavorite({ url: 'https://example.org/path?q=1#part', title: 'Page', sessionId: 'gone' });
  const backup = await createBackup({ ...options, categories: ['library'] });
  await removeLibraryFavorite(saved.id);
  const local = await saveWebFavorite({ url: 'https://EXAMPLE.org:443/path?q=1#part', title: 'Local' });
  await restoreBackup(backup, undefined, { ...replace, strategy: 'merge' });
  expect(await listWebFavorites()).toEqual([local]);
  const damaged = await unpackArchive(backup);
  const data = JSON.parse(new TextDecoder().decode(damaged.files[PAYLOAD_FILES.library]));
  for (const patch of [
    { url: 'javascript:alert(1)' }, { url: 'https://me:secret@example.org' }, { url: 42 },
    { sessionId: '../escape' }, { path: '/uploads/private' }, { messages: [] }, { files: {} },
  ]) {
    data.favorites[0].favorite = { ...saved, ...patch };
    damaged.files[PAYLOAD_FILES.library] = new TextEncoder().encode(JSON.stringify(data));
    await expect(restoreBackup(await packArchive(damaged), undefined, replace)).rejects.toMatchObject({ code: 'corruptBackup' });
  }
  data.favorites[0] = { favorite: saved, assets: { '/workspaces/gone/archive': 'directory' } };
  damaged.files[PAYLOAD_FILES.library] = new TextEncoder().encode(JSON.stringify(data));
  await expect(restoreBackup(await packArchive(damaged), undefined, replace)).rejects.toMatchObject({ code: 'corruptBackup' });
  expect(await listWebFavorites()).toEqual([local]);
  await restoreBackup(backup, undefined, replace);
  expect(await listWebFavorites()).toEqual([saved]);
  await removeLibraryFavorite(saved.id);
});

test('library-only backup restores uploads, workspace files and favorites', async () => {
  const upload = '/uploads/library-backup/upload.bin';
  const output = '/workspaces/library-backup/output.txt';
  const uploadDirectory = '/uploads/library-backup/empty';
  const workspaceDirectory = '/workspaces/library-backup/empty';
  const mtimeMs = 1_700_000_000_123;
  await vfs.mkdir(uploadDirectory, { recursive: true });
  await vfs.mkdir(workspaceDirectory, { recursive: true });
  await vfs.writeFile(upload, new Uint8Array([0, 9, 255]), { mtimeMs });
  await vfs.writeFile(output, 'original output', { mtimeMs: mtimeMs + 1 });
  const reference = await saveFileFavorite(output);
  const snapshot = await saveMessageFavorite({
    sessionId: 'library-backup', title: 'Snapshot', anchors: ['reply'],
    messages: [{
      role: 'toolResult', toolName: 'fs_create_file', toolCallId: 'id', timestamp: 2, isError: false,
      content: [{ type: 'text', text: 'Created /workspaces/library-backup/output.txt (15 bytes)' }],
    }],
  });
  const excluded = await unpackArchive(await createBackup({ ...options, categories: ['library'] }));
  expect(excluded.files['vfs' + output]).toBeUndefined();
  const backup = await createBackup({ ...options, categories: ['library'], includeWorkspaces: true });
  expect(inspectBackup(backup).categories.library).toMatchObject({ included: true, count: 2, fileCount: 1 });
  await vfs.rm('/uploads/library-backup', { recursive: true });
  await vfs.rm('/workspaces/library-backup', { recursive: true });
  await removeLibraryFavorite(snapshot.id);
  await removeLibraryFavorite(reference.id);

  await restoreBackup(backup, undefined, replace);
  const restored = await listLibraryFavorites();
  expect(restored).toContainEqual(reference);
  expect(await vfs.readFile(output, 'utf8')).toBe('original output');
  expect((await vfs.stat(output)).mtimeMs).toBe(mtimeMs + 1);
  expect((await vfs.stat(upload)).mtimeMs).toBe(mtimeMs);
  expect((await vfs.lstat(workspaceDirectory)).isDirectory()).toBe(true);
  expect((await vfs.lstat(uploadDirectory)).isDirectory()).toBe(true);
  expect(Array.from(await vfs.readFile(upload) as unknown as Uint8Array)).toEqual([0, 9, 255]);
  const restoredSnapshot = restored.find(row => row.id === snapshot.id);
  expect(restoredSnapshot?.messages).toEqual(snapshot.messages);
  expect(await vfs.readFile(restoredSnapshot!.files![output], 'utf8')).toBe('original output');

  const localPath = '/uploads/library-backup/new-local.txt';
  await vfs.writeFile(localPath, 'local');
  const local = await saveFileFavorite(localPath);
  await restoreBackup(backup, undefined, { strategy: 'merge', categories: ['library'] });
  expect(await listLibraryFavorites()).toContainEqual(local);
  expect(await vfs.readFile(localPath, 'utf8')).toBe('local');

  const damaged = await unpackArchive(backup);
  for (const key of Object.keys(damaged.files)) {
    if (key.endsWith('/output.txt')) delete damaged.files[key];
  }
  await expect(restoreBackup(await packArchive(damaged), undefined, replace)).rejects.toMatchObject({ code: 'corruptBackup' });
  expect(await listLibraryFavorites()).toContainEqual(local);
  expect(await vfs.readFile(localPath, 'utf8')).toBe('local');
  await restoreBackup(backup, undefined, replace);
  expect(await vfs.exists(localPath)).toBe(false);
  expect((await listLibraryFavorites()).some(row => row.id === local.id)).toBe(false);
  await removeLibraryFavorite(snapshot.id);
  await removeLibraryFavorite(reference.id);
  await vfs.rm('/uploads/library-backup', { recursive: true });
  await vfs.rm('/workspaces/library-backup', { recursive: true });
});

test('legacy omitted library scope preserves data and an explicitly empty scope clears it', async () => {
  const legacy = await createBackup({ ...options, categories: [] });
  const empty = await createBackup({ ...options, categories: ['library'] });
  const path = '/uploads/legacy-library-test.txt';
  await vfs.writeFile(path, 'local');
  const favorite = await saveFileFavorite(path);
  await restoreBackup(legacy, undefined, replace);
  expect(await listLibraryFavorites()).toContainEqual(favorite);
  expect(await vfs.readFile(path, 'utf8')).toBe('local');

  await restoreBackup(empty, undefined, replace);
  expect(await listLibraryFavorites()).toEqual([]);
  expect(await vfs.exists(path)).toBe(false);
});

test('merging library uploads preserves local file conflicts and never writes through VFS symlinks', async () => {
  const root = '/uploads/library-conflicts';
  const other = '/workspaces/other-library-test';
  await vfs.writeFile(`${root}/file-parent/from-backup.txt`, 'uploaded');
  await vfs.writeFile(`${root}/linked-dir/from-backup.txt`, 'uploaded');
  const backup = await createBackup({ ...options, categories: ['library'] });
  await vfs.rm(root, { recursive: true });
  await vfs.writeFile(`${root}/file-parent`, 'kept');
  await vfs.mkdir(other, { recursive: true });
  await vfs.symlink(other, `${root}/linked-dir`);
  await restoreBackup(backup, undefined, { strategy: 'merge', categories: ['library'] });
  expect(await vfs.readFile(`${root}/file-parent`, 'utf8')).toBe('kept');
  expect(await vfs.readlink(`${root}/linked-dir`)).toBe(other);
  expect(await vfs.readdir(other)).toEqual([]);
  await vfs.rm(root, { recursive: true });
  await vfs.rm(other, { recursive: true });
});
