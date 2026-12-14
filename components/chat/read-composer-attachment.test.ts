import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { buildTextPrefix } from '@/lib/agent/attachments';
import { readFileAttachment, readFolderAttachment } from './read-composer-attachment';
import { isLocalFile, readAttachmentFile } from '@/lib/agent/attachment-file';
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
