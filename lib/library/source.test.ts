import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { sessionTreeDb } from '@/lib/persistence/db';
import { buildTextPrefix } from '@/lib/agent/attachments';
import { saveFolderAttachment } from '@/entrypoints/background/chat/folder-attachments';
import { DexieSessionRepo } from '@/lib/persistence/session-tree';
import { vfs } from '@/lib/persistence/vfs';
import { listLibraryDirectory, uploadLibraryItems } from './files';
import { resolveLibraryFileSource } from './source';

it('prefers a directory for confirmed uploads, the producing message for generated files, and keeps both fallbacks', async () => {
  const sessionId = crypto.randomUUID();
  const repository = new DexieSessionRepo(sessionTreeDb);
  const session = await repository.create({ id: sessionId, title: 'File sources' });
  const workspace = '/workspaces/' + sessionId;
  const generated = workspace + '/report.xlsx';
  const oldUpload = workspace + '/uploads/legacy/attached.xlsx';
  const attached = await saveFolderAttachment(sessionId, {
    type: 'folder', name: 'attachment', fileCount: 1, files: [{ path: 'attached.xlsx', data: 'Ag==' }],
  }, []);
  const chatUpload = `${workspace}/${attached.workspacePath}/attached.xlsx`;
  await vfs.writeFile(generated, new Uint8Array([1]));
  await vfs.writeFile(oldUpload, new Uint8Array([3]));
  await session.appendMessage({ role: 'user', timestamp: 0, content: buildTextPrefix([
    { type: 'folder', name: 'legacy', fileCount: 1, workspacePath: 'uploads/legacy' },
  ]) });
  const upload = await uploadLibraryItems(workspace, { files: [new File(['local'], 'local.txt')] });
  const saved = upload.items[0];
  if (saved.status !== 'saved') throw Error(saved.error);
  const local = saved.path;
  const anchor = await session.appendMessage({
    role: 'assistant', api: 'openai-completions', provider: 'openai', model: 'fixture', stopReason: 'toolUse',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [{ type: 'toolCall', id: 'report', name: 'fs_create_office', arguments: {} }],
    timestamp: 1,
  });
  await session.appendMessage({
    role: 'toolResult', toolCallId: 'report', toolName: 'fs_create_office', isError: false,
    details: { writtenPath: generated }, content: [{ type: 'text', text: 'Created report' }], timestamp: 2,
  });

  const files = await listLibraryDirectory(workspace);
  const localEntry = files.find(file => file.path === local);
  const chatEntry = (await listLibraryDirectory(chatUpload.slice(0, chatUpload.lastIndexOf('/'))))[0];
  expect(localEntry?.localUpload).toBe(true);
  expect(chatEntry.localUpload).toBe(true);
  await vfs.writeFile(local, 'edited in place');
  expect((await listLibraryDirectory(workspace)).find(file => file.path === local)?.localUpload).toBe(true);
  const renamedUpload = workspace + '/renamed-local.txt';
  await vfs.rename(local, renamedUpload);
  expect((await listLibraryDirectory(workspace)).find(file => file.path === renamedUpload)?.localUpload).toBe(true);
  await expect(resolveLibraryFileSource(local, sessionId, localEntry?.localUpload)).resolves.toEqual({ kind: 'chat', sessionId, anchors: [] });
  for (const path of [renamedUpload, chatUpload]) {
    await expect(resolveLibraryFileSource(path, sessionId, true)).resolves.toEqual({ kind: 'directory', path });
  }
  await expect(resolveLibraryFileSource(oldUpload, sessionId)).resolves.toEqual({ kind: 'directory', path: oldUpload });
  await expect(resolveLibraryFileSource(generated, sessionId)).resolves.toEqual({ kind: 'chat', sessionId, anchors: [anchor] });
  const renamedReport = workspace + '/final.xlsx';
  await vfs.rename(generated, renamedReport);
  await session.appendMessage({
    role: 'assistant', api: 'openai-completions', provider: 'openai', model: 'fixture', stopReason: 'toolUse',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [{ type: 'toolCall', id: 'rename', name: 'fs_rename', arguments: { old_path: generated, new_path: renamedReport } }],
    timestamp: 3,
  });
  await session.appendMessage({
    role: 'toolResult', toolCallId: 'rename', toolName: 'fs_rename', isError: false, details: {},
    content: [{ type: 'text', text: `Renamed ${generated} → ${renamedReport}` }], timestamp: 4,
  });
  await expect(resolveLibraryFileSource(renamedReport, sessionId)).resolves.toEqual({ kind: 'chat', sessionId, anchors: [anchor] });
  await vfs.writeFile(generated, 'replacement without a tool receipt');
  await expect(resolveLibraryFileSource(generated, sessionId)).resolves.toEqual({ kind: 'chat', sessionId, anchors: [] });
  const folderUpload = await uploadLibraryItems(workspace, {
    name: 'project', files: [{ path: 'document.txt', file: new Blob(['uploaded']) }],
  });
  const folder = folderUpload.items[0];
  const document = folderUpload.items[1];
  if (folder.status !== 'saved' || document.status !== 'saved') throw Error('Upload fixture failed');
  expect((await listLibraryDirectory(folder.path)).find(file => file.path === document.path)?.localUpload).toBe(true);
  await vfs.rm(document.path);
  await vfs.writeFile(document.path, 'replacement');
  expect((await listLibraryDirectory(folder.path)).find(file => file.path === document.path)?.localUpload).toBeUndefined();
  await expect(resolveLibraryFileSource(workspace + '/unknown.txt', sessionId)).resolves.toEqual({ kind: 'chat', sessionId, anchors: [] });
  await repository.delete(await session.getMetadata());
  await expect(resolveLibraryFileSource(renamedReport, sessionId)).resolves.toEqual({ kind: 'directory', path: renamedReport });
  await vfs.rm(workspace, { recursive: true });
  await expect(resolveLibraryFileSource(renamedReport, sessionId)).resolves.toBeUndefined();
});
