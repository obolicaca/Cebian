import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { applySessionsTransactional, updateSessionTitle } from '@/lib/persistence/db';
import { vfs } from '@/lib/persistence/vfs';
import { VfsFileStore } from '@/lib/persistence/vfs-file-store';
import { filterLibraryFiles, listLibraryDirectory, listLibraryFiles, listLibraryTree, searchLibraryFiles, uploadLibraryItems } from './files';

describe('library file listings', () => {
  it('includes empty and nested directories in the recursive search index', async () => {
    await vfs.mkdir('/uploads/tree/nested-empty', { recursive: true });
    expect(await listLibraryTree()).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '/uploads/tree', isDirectory: true }),
      expect.objectContaining({ path: '/uploads/tree/nested-empty', isDirectory: true, mtimeMs: expect.any(Number) }),
    ]));
    expect(filterLibraryFiles(await listLibraryTree(), 'nested-empty')).toEqual([
      expect.objectContaining({ path: '/uploads/tree/nested-empty', isDirectory: true }),
    ]);
    await vfs.rm('/uploads/tree', { recursive: true });
  });

  it('browses one level and searches the metadata of real files across both roots', async () => {
    const sessionId = 'ed67eb64-ad08-4c2a-aa0f-23dbf617eda9';
    const workspace = '/workspaces/' + sessionId;
    await applySessionsTransactional(() => ({ clearAll: false, toPut: [{
      id: sessionId, title: 'Weekly review', createdAt: 1, updatedAt: 1, messages: [],
      model: '', provider: '', userInstructions: '', thinkingLevel: '', messageCount: 0,
    }] }));
    await vfs.writeFile(workspace + '/draft/报告.md', 'old');
    const generated = await vfs.stat(workspace + '/draft/报告.md');
    await vfs.writeFile('/uploads/import/报告.pdf', 'local');
    await vfs.writeFile('/home/user/.cebian/private.txt', 'hidden');
    await vfs.symlink('/home/user/.cebian', '/uploads/alias');

    expect((await listLibraryDirectory('/')).map(({ path }) => path)).toEqual(['/uploads', '/workspaces']);
    expect(await listLibraryDirectory('/uploads')).toEqual([
      expect.objectContaining({ name: 'import', path: '/uploads/import', isDirectory: true }),
    ]);
    expect(await listLibraryDirectory('/uploads/alias')).toEqual([]);
    expect(await listLibraryDirectory('/missing')).toEqual([]);
    expect((await listLibraryFiles()).map(({ path }) => path)).toEqual([
      '/uploads/import/报告.pdf', workspace + '/draft/报告.md',
    ]);
    expect(await searchLibraryFiles('报告')).toHaveLength(2);
    expect(await searchLibraryFiles('WEEKLY review')).toEqual([{
      path: workspace + '/draft/报告.md', name: '报告.md', isDirectory: false,
      size: 3, mtimeMs: generated.mtimeMs, sessionId, sessionTitle: 'Weekly review',
    }]);
    await updateSessionTitle(sessionId, 'New title');
    expect(await searchLibraryFiles('weekly')).toEqual([]);
    expect(await searchLibraryFiles('New title')).toEqual([
      expect.objectContaining({ path: workspace + '/draft/报告.md', sessionTitle: 'New title' }),
    ]);
  });
});

describe('library uploads', () => {
  it('allocates different names for concurrent uploads and keeps the previous file', async () => {
    await vfs.writeFile('/uploads/collision/report.pdf', 'original');
    const results = await Promise.all(['first', 'second'].map(text =>
      uploadLibraryItems('/uploads/collision', { files: [new File([text], 'report.pdf')] })));
    const paths = results.flatMap(result => result.items.map(item => item.status === 'saved' ? item.path : item.error));
    expect(paths.sort()).toEqual(['/uploads/collision/report (2).pdf', '/uploads/collision/report (3).pdf']);
    expect(results.map(result => [result.savedCount, result.failedCount])).toEqual([[1, 0], [1, 0]]);
    expect(await vfs.readFile('/uploads/collision/report.pdf', 'utf8')).toBe('original');
    expect((await Promise.all(paths.map(path => vfs.readFile(path, 'utf8')))).sort()).toEqual(['first', 'second']);
  });
});

it('imports a numbered directory tree, preserves empty folders, and reports directory changes', async () => {
  await vfs.writeFile('/uploads/选集/original.txt', 'keep');
  const changed: string[] = [];
  const unsubscribe = vfs.onChange(event => changed.push(event.path));
  try {
    const result = await uploadLibraryItems('/uploads', {
      name: '选集',
      directories: ['empty/deep'],
      files: [{ path: 'readme/报告.md', file: new Blob(['new']) }],
    });
    expect(result).toMatchObject({ destination: '/uploads', savedCount: 5, failedCount: 0 });
    expect(result.items).toEqual(expect.arrayContaining([
      { relativePath: '选集', isDirectory: true, status: 'saved', path: '/uploads/选集 (2)' },
      { relativePath: '选集/empty/deep', isDirectory: true, status: 'saved', path: '/uploads/选集 (2)/empty/deep' },
      { relativePath: '选集/readme/报告.md', isDirectory: false, status: 'saved', path: '/uploads/选集 (2)/readme/报告.md' },
    ]));
    expect(changed).toContain('/uploads/选集 (2)/empty/deep');
    expect(await vfs.readdir('/uploads/选集 (2)/empty/deep')).toEqual([]);
    expect(await vfs.readFile('/uploads/选集 (2)/readme/报告.md', 'utf8')).toBe('new');
    expect(await vfs.readFile('/uploads/选集/original.txt', 'utf8')).toBe('keep');
  } finally {
    unsubscribe();
  }
});

it('retries only failed items under the original numbered directory and coalesces concurrent retries', async () => {
  let fail = true;
  class RetryableBlob extends Blob {
    override async arrayBuffer() {
      if (fail) throw new Error('Local file temporarily unavailable');
      return super.arrayBuffer();
    }
  }
  await vfs.mkdir('/uploads/retry-batch');
  const input = {
    name: 'retry-batch',
    files: [
      { path: 'already.txt', file: new Blob(['keep']) },
      { path: 'sub/retry.txt', file: new RetryableBlob(['saved after retry']) },
    ],
  };
  const first = await uploadLibraryItems('/uploads', input);
  expect(first).toMatchObject({
    savedCount: 3, failedCount: 1,
    items: expect.arrayContaining([{
      relativePath: 'retry-batch/sub/retry.txt', isDirectory: false, status: 'failed',
      error: 'Local file temporarily unavailable',
    }]),
  });

  fail = false;
  const [result, duplicate] = await Promise.all([
    uploadLibraryItems('/uploads', input, { retry: first }),
    uploadLibraryItems('/uploads', input, { retry: first }),
  ]);
  expect(duplicate).toEqual(result);
  expect(result).toMatchObject({ savedCount: 4, failedCount: 0 });
  expect((await vfs.readdir('/uploads/retry-batch (2)')).sort()).toEqual(['already.txt', 'sub']);
  expect(await vfs.readdir('/uploads/retry-batch (2)/sub')).toEqual(['retry.txt']);
  expect(await vfs.readFile('/uploads/retry-batch (2)/sub/retry.txt', 'utf8')).toBe('saved after retry');
  expect(await vfs.exists('/uploads/retry-batch (3)')).toBe(false);
});

it('rejects path escapes, symlink destinations, and destinations changed during upload', async () => {
  await vfs.mkdir('/home/user/.cebian/upload-target');
  await vfs.mkdir('/uploads/before-read');
  await vfs.symlink('/home/user/.cebian/upload-target', '/uploads/linked-target');
  const files = { files: [new File(['content'], 'escape.txt')] };
  for (const target of ['/', '/workspaces', '/uploads/../home/user/.cebian/upload-target', '/uploads/linked-target']) {
    expect(await uploadLibraryItems(target, files)).toMatchObject({ savedCount: 0, failedCount: 1 });
  }
  class RetargetedFile extends File {
    override async arrayBuffer() {
      await vfs.rmdir('/uploads/before-read');
      await vfs.symlink('/home/user/.cebian/upload-target', '/uploads/before-read');
      return super.arrayBuffer();
    }
  }
  const result = await uploadLibraryItems('/uploads/before-read', {
    files: [new RetargetedFile(['content'], 'escape.txt')],
  });
  expect(result).toMatchObject({ savedCount: 0, failedCount: 1 });
  expect(await uploadLibraryItems('/uploads', {
    name: 'invalid-paths',
    files: ['../outside', '/absolute', 'x\\\\escape', 'nested/../elsewhere'].map(path => ({ path, file: new Blob() })),
  })).toMatchObject({ savedCount: 1, failedCount: 4 });
  expect(await vfs.readdir('/home/user/.cebian/upload-target')).toEqual([]);
  expect(await vfs.readdir('/uploads/invalid-paths')).toEqual([]);
  expect(await uploadLibraryItems('/uploads', { files: [] })).toEqual({
    destination: '/uploads', items: [], savedCount: 0, failedCount: 0,
  });
});

it('writes to existing subdirectories of a conversation workspace', async () => {
  const sessionId = '3bed1120-8ef3-4591-9b11-b990322e2822';
  const workspace = '/workspaces/' + sessionId;
  const destination = workspace + '/draft';
  await applySessionsTransactional(() => ({ clearAll: false, toPut: [{
    id: sessionId, title: 'Upload target', createdAt: 1, updatedAt: 1, messages: [],
    model: '', provider: '', userInstructions: '', thinkingLevel: '', messageCount: 0,
  }] }));
  await vfs.mkdir(destination, { recursive: true });
  const result = await uploadLibraryItems(destination, { files: [new File(['session bytes'], 'notes.txt')] });
  expect(result).toMatchObject({
    savedCount: 1, failedCount: 0,
    items: [{ path: destination + '/notes.txt', status: 'saved' }],
  });
  expect(await vfs.readFile(destination + '/notes.txt', 'utf8')).toBe('session bytes');
  expect(await uploadLibraryItems(workspace + '/absent', {
    files: [new File([], 'notes.txt')],
  })).toMatchObject({ savedCount: 0, failedCount: 1 });
  expect(await vfs.exists(workspace + '/absent')).toBe(false);
});

it('keeps a partial batch bound to its original selection and saved directories', async () => {
  let fail = true;
  class RetryableBlob extends Blob {
    override async arrayBuffer() {
      if (fail) throw new Error('Try again later');
      return super.arrayBuffer();
    }
  }
  const input = { name: 'bound-batch', files: [{ path: 'retry.txt', file: new RetryableBlob(['original']) }] };
  const first = await uploadLibraryItems('/uploads', input);
  expect(first).toMatchObject({ savedCount: 1, failedCount: 1 });
  const differentInput = { name: input.name, files: [{ path: 'retry.txt', file: new Blob(['replacement']) }] };
  await expect(uploadLibraryItems('/uploads', differentInput, { retry: first })).rejects.toThrow(/original upload/);

  await vfs.rename('/uploads/bound-batch', '/uploads/moved-batch');
  await vfs.mkdir('/uploads/bound-batch');
  fail = false;
  expect(await uploadLibraryItems('/uploads', input, { retry: first })).toMatchObject({ savedCount: 1, failedCount: 1 });
  expect(await vfs.readdir('/uploads/bound-batch')).toEqual([]);
});

it('withholds success during a failed index commit and retries at the same path', async () => {
  await vfs.mkdir('/uploads/commit-test');
  const changed: string[] = [];
  const unsubscribe = vfs.onChange(event => changed.push(event.path));
  const file = new File(['durable'], 'commit.txt');
  const input = { files: [file] };
  const destination = '/uploads/commit-test';
  const store = vi.spyOn(VfsFileStore.prototype, 'saveSuperblock').mockRejectedValueOnce(new Error('Index commit failed'));
  try {
    const first = await uploadLibraryItems(destination, input);
    expect(first).toMatchObject({
      savedCount: 0, failedCount: 1,
      items: [{ relativePath: 'commit.txt', status: 'failed', error: 'Index commit failed' }],
    });
    expect(await vfs.readdir(destination)).toEqual([]);
    expect(changed).toEqual([]);
    const retry = await uploadLibraryItems(destination, input, { retry: first });
    expect(retry).toMatchObject({ items: [{ status: 'saved', path: destination + '/commit.txt' }] });
    expect([...new Set(changed)]).toEqual([destination + '/commit.txt']);
    expect(await vfs.readFile(destination + '/commit.txt', 'utf8')).toBe('durable');
  } finally {
    store.mockRestore();
    unsubscribe();
  }
});

it('Latest lists the allocated upload root, not its descendants or a guessed legacy root', async () => {
  const base = '/uploads/latest-test';
  await vfs.writeFile(`${base}/project/legacy.txt`, 'keep');
  await uploadLibraryItems(base, { name: 'project', files: [{ path: 'plans/a.pdf', file: new Blob(['a']) }] });
  await uploadLibraryItems(base, { files: [new File(['b'], 'notes.md')] });
  const { listLatestLibraryEntries } = await import('./files');
  const paths = (await listLatestLibraryEntries()).map(entry => entry.path).filter(path => path.startsWith(base + '/'));
  expect(paths.sort()).toEqual([`${base}/notes.md`, `${base}/project (2)`, `${base}/project/legacy.txt`]);
});

it('keeps a subsequent standalone upload visible even at a former folder member path', async () => {
  const root = '/uploads/reused-member';
  await uploadLibraryItems('/uploads', { name: 'reused-member', files: [{ path: 'notes.md', file: new Blob(['old']) }] });
  await vfs.unlink(root + '/notes.md');
  await uploadLibraryItems(root, { files: [new File(['new'], 'notes.md')] });
  const { listLatestLibraryEntries } = await import('./files');
  expect((await listLatestLibraryEntries()).map(entry => entry.path)).toContain(root + '/notes.md');
});

it('excludes import copies from Latest and its search, but not the file directory', async () => {
  const root = '/workspaces/11111111-1111-4111-8111-111111111111/uploads';
  const marker = root + '/.library-imports';
  const snapshot = marker + '/22222222-2222-4222-8222-222222222222/quote.md';
  const original = root + '/quote.md';
  await vfs.writeFile(snapshot, 'copy');
  await vfs.writeFile(original, 'original');
  const { listLatestLibraryEntries } = await import('./files');
  for (const entries of [await listLatestLibraryEntries(), await listLibraryTree('latest')]) {
    expect(entries.map(entry => entry.path)).toContain(original);
    expect(entries.filter(entry => entry.path.startsWith(marker))).toEqual([]);
  }
  expect((await listLibraryDirectory(root, 'latest')).map(entry => entry.path)).not.toContain(marker);
  expect((await listLibraryTree()).map(entry => entry.path)).toContain(snapshot);
});

it('keeps committed uploads visible and retries without extra copies when provenance is unavailable', async () => {
  const { listLatestLibraryEntries } = await import('./files');
  await listLatestLibraryEntries(); // Open the store before simulating a quota error.
  const put = IDBObjectStore.prototype.put;
  const failure = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function(this: IDBObjectStore, ...args) {
    if (this.name === 'roots') throw new DOMException('index unavailable', 'QuotaExceededError');
    return put.apply(this, args);
  });
  try {
    const input = { name: 'index-offline', files: [{ path: 'child.txt', file: new Blob(['written']) }] };
    const saved = await uploadLibraryItems('/uploads', input);
    expect(saved.failedCount).toBe(0);
    expect((await listLatestLibraryEntries()).map(f => f.path)).toContain('/uploads/index-offline/child.txt');
    expect(await uploadLibraryItems('/uploads', input, { retry: saved })).toEqual(saved);
    expect(await vfs.exists('/uploads/index-offline (2)')).toBe(false);
  } finally { failure.mockRestore(); }
});
