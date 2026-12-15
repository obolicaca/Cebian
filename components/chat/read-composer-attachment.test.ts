import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { buildTextPrefix } from '@/lib/agent/attachments';
import { readFileAttachment, readFolderAttachment } from './read-composer-attachment';
import { isLocalFile, readAttachmentFile, readAttachmentFolder } from '@/lib/agent/attachment-file';
import { readFolderUploadContents, releaseFolderUploads } from '@/lib/persistence/folder-uploads';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));
const signal = new AbortController().signal;

it('retains exact UTF-16 bytes while sending decoded text and supports existing text-only drafts', async () => {
  const bytes = new Uint8Array([255, 254, 65, 0, 66, 0]);
  const file = new File([bytes], 'note.txt', { type: 'text/plain' });
  const attachment = await readFileAttachment(file, 'text', 'upload', signal);
  expect(buildTextPrefix([attachment])).toContain('\nAB\n');
  expect(buildTextPrefix([attachment])).not.toContain('originalBytes');
  expect(buildTextPrefix([attachment])).not.toContain('//5BAEIA');
  const { file: preview } = await readAttachmentFile(JSON.parse(JSON.stringify(attachment)));
  expect(preview.name).toBe('note.txt');
  expect(new Uint8Array(await preview.arrayBuffer())).toEqual(bytes);
  const { file: legacy } = await readAttachmentFile({ type: 'file', name: 'empty.md', content: '', size: 0, mimeType: 'text/markdown' });
  expect(await legacy.text()).toBe('');
});

vi.mock('@/lib/content/parse-office-document', () => ({ parseOfficeDocument: async () => 'Full text '.repeat(5000) }));

it.each(['document', 'workspace-file'] as const)('reads the original staged %s without consuming the draft or treating a one-file folder as a file', async kind => {
  const name = kind === 'document' ? 'deck.pptx' : 'log.txt';
  const file = new File(['original bytes'], name);
  const single = await readFileAttachment(file, kind, 'upload', signal);
  const folder = await readFolderAttachment(name, [{ path: name, file }], signal, false);
  try {
    expect(isLocalFile(folder)).toBe(false);
    expect(isLocalFile(single)).toBe(true);
    if (single.type !== 'folder') throw Error('Expected staged file');
    expect(isLocalFile({ ...single, librarySource: { kind: 'file', path: '/uploads/' + name } })).toBe(false);
    const { file: original, extracted } = await readAttachmentFile(single);
    expect(await original.text()).toBe('original bytes');
    if (kind === 'document') {
      expect(extracted).toBe('Full text '.repeat(5000));
      expect(extracted).not.toBe(single.office?.preview);
    } else expect(extracted).toBeUndefined();
    expect(await (await readFolderUploadContents(single)).files[0].blob.text()).toBe('original bytes');
    await expect(readAttachmentFile({ ...single, paths: ['../other'] })).rejects.toThrow();
  } finally {
    await releaseFolderUploads([single, folder]);
  }
  await expect(readAttachmentFile(single)).rejects.toThrow();
});

it('opens task singleFile and inline ZIP bytes, rejecting ambiguous folders and summary-only Office drafts', async () => {
  const folder = { type: 'folder' as const, name: 'raw.pdf', fileCount: 1, files: [{ path: 'raw.pdf', data: 'AP8=' }] };
  expect(isLocalFile(folder)).toBe(false);
  const single = { ...folder, singleFile: true as const };
  const zip = { type: 'folder' as const, name: 'raw.zip', fileCount: 0, archive: 'AP8=' };
  for (const attachment of [single, zip]) {
    expect(isLocalFile(attachment)).toBe(true);
    const { file } = await readAttachmentFile(attachment);
    expect(file.name).toBe(attachment.name);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([0, 255]));
  }
  await expect(readAttachmentFile({ ...single, name: 'other.pdf' })).rejects.toThrow();
  await expect(readAttachmentFile({ ...single, uploadId: crypto.randomUUID() })).rejects.toThrow();
  await expect(readAttachmentFile({ ...single, files: undefined, office: { preview: 'summary', textPath: 'parsed.md' } })).rejects.toThrow();
});

vi.mock('@/lib/content/read-chat-packed-archive', () => ({
  readChatPackedArchive: async () => [{ path: 'entry.txt', file: new Blob(['unpacked']) }],
}));

it('retains the original packed archive for preview while sending the expanded entries', async () => {
  const attachment = await readFileAttachment(new File(['packed'], 'example.7z'), 'archive', 'upload', signal);
  try {
    expect(isLocalFile(attachment)).toBe(true);
    const { file } = await readAttachmentFile(attachment);
    expect(await file.text()).toBe('packed');
    if (attachment.type !== 'folder') throw Error('Expected staged archive');
    const { files } = await readFolderUploadContents(attachment);
    expect(files.map(item => item.path)).toEqual(['entry.txt']);
  } finally {
    await releaseFolderUploads([attachment]);
  }
});

it('previews a one-member staged folder with full extracted text and leaves the draft readable after a manifest error', async () => {
  const file = new File(['original'], 'deck.pptx');
  const folder = await readFolderAttachment('docs', [{ path: 'sub/deck.pptx', file }], signal, false);
  try {
    const snapshot = await readAttachmentFolder(folder);
    expect(snapshot.name).toBe('docs');
    expect(snapshot.files).toHaveLength(1);
    expect(snapshot.files[0].path).toBe('sub/deck.pptx');
    expect(snapshot.files[0].extracted).toBe('Full text '.repeat(5000));
    expect(await snapshot.files[0].blob.text()).toBe('original');
    await expect(readAttachmentFolder({ ...folder, paths: ['other'] })).rejects.toThrow();
    await readFolderUploadContents(folder);
  } finally {
    await releaseFolderUploads([folder]);
  }
  await expect(readAttachmentFolder(folder)).rejects.toThrow();
});

it('reads inline originals by relative path and excludes only declared parse caches', async () => {
  const folder = await readAttachmentFolder({
    type: 'folder', name: 'docs', fileCount: 3,
    files: [{ path: 'a/doc.pdf', data: 'AP8=' }, { path: 'b/parsed.md', data: '' }, { path: 'cache.md', data: 'YQ==' }],
    officeEntries: [{ path: 'a/doc.pdf', textPath: 'cache.md' }],
  });
  expect(folder.files.map(file => file.path)).toEqual(['a/doc.pdf', 'b/parsed.md']);
  expect(new Uint8Array(await folder.files[0].blob.arrayBuffer())).toEqual(new Uint8Array([0, 255]));
  expect(folder.files[0].extracted).toBe('a');
  expect(folder.files[1].extracted).toBeUndefined();
  expect(folder.files[1].blob.size).toBe(0);
});

it('rejects inconsistent or ambiguous folder manifests before preview', async () => {
  const folder = { type: 'folder' as const, name: 'docs', fileCount: 2, files: [{ path: 'a', data: '' }, { path: 'b', data: '' }] };
  for (const invalid of [
    { ...folder, fileCount: 1 }, { ...folder, name: '../docs' }, { ...folder, paths: ['b', 'a'] },
    { ...folder, singleFile: true as const }, { ...folder, archive: '' },
    { ...folder, librarySource: { kind: 'folder' as const, path: '/docs' } },
    ...[['a', 'a'], ['a', 'a/b/c'], ['a/b', 'a'], ['/a', 'b'], ['a/../b', 'b'], ['a', 'C:/b']]
      .map(paths => ({ ...folder, files: paths.map(path => ({ path, data: '' })) })),
  ]) await expect(readAttachmentFolder(invalid)).rejects.toThrow();
});

it('saves text-only Office drafts as Markdown, never as a counterfeit Office document', async () => {
  const preview = await readAttachmentFile({ type: 'file', name: 'report.docx', content: '# Full report', size: 13, mimeType: 'text/plain' });
  expect(preview.file.name).toBe('report.md');
  expect(preview.format).toBe('markdown');
  expect(await preview.file.text()).toBe('# Full report');
  const cache = await readAttachmentFile({
    type: 'folder', name: 'report.docx', fileCount: 1, files: [{ path: 'parsed.md', data: btoa('complete') }],
    office: { textPath: 'parsed.md', preview: 'sum' },
  });
  expect(cache.file.name).toBe('report.md');
  expect(await cache.file.text()).toBe('complete');
});
