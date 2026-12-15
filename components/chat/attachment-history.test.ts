import 'fake-indexeddb/auto';
import { expect, it } from 'vitest';
import { extractImages, MAX_ATTACHMENT_COUNT, type Attachment } from '@/lib/agent/attachments';
import { readFolderUploadContents, stageFolderUpload } from '@/lib/persistence/folder-uploads';
import { restoreAttachmentOrder, trimLibraryHistory } from './attachment-history';

it('资料库撤销缓存超限时释放最早的暂存目录和 ID，保留本地粘贴项', async () => {
  const local: Attachment = { type: 'image', source: 'paste', mimeType: 'image/png', data: 'AA==' };
  const oldest: Attachment = {
    ...await stageFolderUpload('docs', [{ path: 'report.txt', file: new Blob(['text']) }]),
    librarySource: { kind: 'folder', path: '/uploads/docs' },
  };
  const removed = new Map<string, Attachment>([['local', local], ['oldest', oldest]]);
  const ids = new WeakMap<Attachment, string>([[local, 'local'], [oldest, 'oldest']]);
  for (let i = 0; i < MAX_ATTACHMENT_COUNT; i++) {
    const image: Attachment = { ...local, source: 'upload', librarySource: { kind: 'file', path: `/uploads/${i}.png` } };
    removed.set(String(i), image);
    ids.set(image, String(i));
  }
  await trimLibraryHistory(removed, ids);
  expect(removed.size).toBe(MAX_ATTACHMENT_COUNT + 1);
  expect(removed.has('oldest')).toBe(false);
  expect(ids.has(oldest)).toBe(false);
  expect(removed.get('local')).toBe(local);
  expect(ids.get(local)).toBe('local');
  await expect(readFolderUploadContents(oldest)).rejects.toThrow('unavailable');
});

it('撤销删除首张资料库图片时按引用顺序发送，并保留尚未插入引用的附件', () => {
  const first: Attachment = {
    type: 'image', name: 'same.png', source: 'upload', mimeType: 'image/png', data: 'AQ==',
    librarySource: { kind: 'file', path: '/uploads/one/same.png' },
  };
  const second: Attachment = { ...first, data: 'Ag==', librarySource: { kind: 'file', path: '/uploads/two/same.png' } };
  const pending: Attachment = { type: 'folder', name: 'pending', fileCount: 1 };
  const ids = new WeakMap<Attachment, string>([[first, 'a'], [second, 'b']]);
  const result = restoreAttachmentOrder([second, pending], [first], new Set(['a', 'b']), ids);
  expect(result).toEqual([first, second, pending]);
  expect(extractImages(result).map(image => image.data)).toEqual(['AQ==', 'Ag==']);
});
