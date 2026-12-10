import 'fake-indexeddb/auto';
import { isLibraryImportSnapshotPath } from '@/lib/agent/folder-attachment';
import { composerSnapshot } from './composer-content';
import { composeUserMessage } from '@/entrypoints/background/agent/prompt-composer';
import { readComposerDisplay, stripComposerDisplay } from '@/lib/agent/composer-display';
import { expect, it, vi } from 'vitest';
import { listLatestLibraryEntries, listLibraryDirectory, listLibraryTree } from '@/lib/library/files';
import { vfs } from '@/lib/persistence/vfs';
import { findQuoteTokens } from '@/lib/agent/quote-tokens';
import { saveFolderAttachment } from '@/entrypoints/background/chat/folder-attachments';
import { prepareLibraryDraft } from './library-import';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));

const options = { slots: 5, images: true, signal: new AbortController().signal };
it('sends a staged folder snapshot after its source disappears and keeps the entire selected transcript', async () => {
  const path = '/uploads/selected';
  const text = 'User: selected\nAssistant: ' + '完整'.repeat(8000);
  await vfs.writeFile(path + '/nested/data.bin', new Uint8Array([0, 255, 23]));
  const draft = await prepareLibraryDraft([{ kind: 'folder', path, name: 'selected' }, { kind: 'snippet', title: 'Saved', text }], options);
  await vfs.rm(path, { recursive: true });
  expect(findQuoteTokens(draft.tokens.join(' '))).toMatchObject([{ title: 'Saved', quote: text }]);
  const folder = draft.attachments[0];
  if (folder.type !== 'folder') throw Error('missing folder');
  const written: string[] = [];
  await saveFolderAttachment(crypto.randomUUID(), folder, written);
  expect(Array.from(await vfs.readFile(written[0] + '/nested/data.bin') as Uint8Array)).toEqual([0, 255, 23]);
});

it('retains the label and complete multi-message selection in both the rendered and model-facing message', async () => {
  const title = '资料'.repeat(300);
  const transcript = 'User: saved question\n\nAssistant: saved answer';
  const { tokens } = await prepareLibraryDraft([{ kind: 'snippet', title, text: transcript }], options);
  const value = `existing draft ${tokens[0]}`;
  const display = composerSnapshot(value, [], [], new WeakMap());
  const message = await composeUserMessage(value, [], false, [], [], [], display, false);
  expect(findQuoteTokens(readComposerDisplay(message)!.text)).toMatchObject([{ title, quote: transcript }]);
  expect(stripComposerDisplay(message)).toContain(JSON.stringify([{ title, transcript }]));
  expect(stripComposerDisplay(message)).not.toContain('⟦cebian-');
});

it('marks only imported workspace copies, not ordinary uploads or similarly named library folders', async () => {
  const session = crypto.randomUUID();
  const input = { type: 'folder' as const, name: 'copy', fileCount: 1, files: [{ path: 'note.txt', data: 'eA==' }] };
  const written: string[] = [];
  const local = await saveFolderAttachment(session, input, written);
  const imported = await saveFolderAttachment(session, { ...input, libraryImport: true }, written);
  const root = `/workspaces/${session}/`;
  expect(isLibraryImportSnapshotPath(root + imported.workspacePath + '/note.txt')).toBe(true);
  expect(isLibraryImportSnapshotPath(root + local.workspacePath + '/note.txt')).toBe(false);
  expect(isLibraryImportSnapshotPath('/uploads/' + imported.workspacePath + '/note.txt')).toBe(false);
  const importedFile = root + imported.workspacePath + '/note.txt';
  const localFile = root + local.workspacePath + '/note.txt';
  for (const latest of [await listLatestLibraryEntries(), await listLibraryTree('latest')]) {
    expect(latest.map(entry => entry.path)).toContain(localFile);
    expect(latest.map(entry => entry.path)).not.toContain(importedFile);
  }
  expect((await listLibraryDirectory(root + imported.workspacePath)).map(entry => entry.path)).toEqual([importedFile]);
  expect((await listLibraryTree()).map(entry => entry.path)).toContain(importedFile);
});

it('resolves a conversation workspace as a selectable business folder, but never a system root', async () => {
  const name = crypto.randomUUID();
  const path = '/workspaces/' + name;
  await vfs.writeFile(path + '/artifact.bin', new Uint8Array([1]));
  const { attachments } = await prepareLibraryDraft([{ kind: 'folder', name, path }], options);
  expect(attachments).toMatchObject([{ type: 'folder', fileCount: 1, paths: ['artifact.bin'] }]);
  for (const root of ['uploads', 'workspaces']) {
    await expect(prepareLibraryDraft([{ kind: 'folder', name: root, path: '/' + root }], options)).rejects.toThrow('/' + root);
  }
});

it('rejects a mixed selection rather than silently dropping an unreadable or over-limit item', async () => {
  const path = '/uploads/selection';
  await vfs.mkdir(path + '/empty', { recursive: true });
  await vfs.symlink('/home/user', path + '/linked');
  for (const [kind, name] of [['folder', 'empty'], ['folder', 'linked'], ['file', 'gone.txt']] as const) {
    await expect(prepareLibraryDraft([{ kind: 'snippet', title: 'Selected', text: 'Saved' }, { kind, name, path: `${path}/${name}` }], options)).rejects.toThrow(name);
  }
});

it('adds a large Markdown file alongside its folder and sends both as workspace snapshots', async () => {
  const path = '/uploads/large-markdown';
  const name = 'notes.md';
  const text = '# Upload regression\n' + 'line of text\n'.repeat(20_000);
  await vfs.writeFile(`${path}/${name}`, text);
  try {
    const { attachments } = await prepareLibraryDraft([
      { kind: 'folder', name: 'large-markdown', path },
      { kind: 'file', name, path: `${path}/${name}` },
    ], options);
    const sessionId = crypto.randomUUID();
    for (const attachment of attachments) {
      if (attachment.type !== 'folder') throw Error('expected a workspace snapshot');
      const paths: string[] = [];
      const saved = await saveFolderAttachment(sessionId, attachment, paths);
      expect(saved.workspacePath).toContain('.library-imports/');
      expect(await vfs.readFile(`${paths[0]}/${name}`, 'utf8')).toBe(text);
      const sent = await composeUserMessage('Read the attachment', [saved], false, [], [], [], undefined, false);
      expect(stripComposerDisplay(sent)).toContain(saved.workspacePath);
      expect(stripComposerDisplay(sent)).not.toContain(text);
    }
    expect(attachments).toHaveLength(2);
  } finally {
    await vfs.rm(path, { recursive: true });
  }
});

it('copies same-named text files independently into an existing draft and sent message', async () => {
  // Node provides File but not the browser FileReader used by the real local intake adapter.
  vi.stubGlobal('FileReader', class {
    result?: string;
    onload?: () => void;
    async readAsText(file: File) { this.result = await file.text(); this.onload?.(); }
  });
  try {
    const picks = ['one', 'two'].map(dir => ({ kind: 'file' as const, path: `/uploads/${dir}/notes.txt`, name: 'notes.txt' }));
    await Promise.all(picks.map((pick, i) => vfs.writeFile(pick.path, i ? 'second snapshot' : 'first snapshot')));
    const { attachments } = await prepareLibraryDraft(picks, options);
    await Promise.all(picks.map(pick => vfs.rm(pick.path)));
    expect(attachments).toMatchObject([{ type: 'file', name: 'notes.txt', content: 'first snapshot' }, { type: 'file', name: 'notes.txt', content: 'second snapshot' }]);
    const display = composerSnapshot('existing draft', [], attachments, new WeakMap());
    const sent = await composeUserMessage('existing draft', attachments, false, [], [], [], display, false);
    expect(readComposerDisplay(sent)?.attachments?.map(a => a.name)).toEqual(['notes.txt', 'notes.txt']);
    expect(stripComposerDisplay(sent)).toContain('first snapshot');
    expect(stripComposerDisplay(sent)).toContain('second snapshot');
    expect(stripComposerDisplay(sent)).toContain('existing draft');
    expect(sent).not.toContain('/uploads/');
  } finally { vi.unstubAllGlobals(); }
});
