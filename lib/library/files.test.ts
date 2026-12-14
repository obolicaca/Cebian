import 'fake-indexeddb/auto';
import FS from '@isomorphic-git/lightning-fs';
import { describe, expect, it, vi } from 'vitest';
import { applySessionsTransactional, updateSessionTitle } from '@/lib/persistence/db';
import { vfs } from '@/lib/persistence/vfs';
import { VfsFileStore } from '@/lib/persistence/vfs-file-store';
import { inspectLibraryTarget, filterLibraryFiles, listLibraryDirectory, listLibraryFiles, listLibraryTree, searchLibraryFiles, uploadLibraryItems } from './files';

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
    const input = { name: 'index-offline', files: [
      { path: 'child.txt', file: new Blob(['written']) },
      { path: 'changed.txt', file: new Blob(['first']) },
    ] };
    const saved = await uploadLibraryItems('/uploads', input);
    expect(saved.failedCount).toBe(0);
    expect(saved.indexError).toContain('index unavailable');
    expect((await listLatestLibraryEntries()).map(f => f.path)).toContain('/uploads/index-offline/child.txt');
    const second = await uploadLibraryItems('/uploads', input, { retry: saved });
    expect(second).toEqual(saved);
    failure.mockRestore();
    await vfs.writeFile('/uploads/index-offline/changed.txt', 'replacement');
    second.items.length = 0;
    const refreshed: Promise<string[]>[] = [];
    const stop = vfs.onChange(event => {
      if (event.path === '/uploads/index-offline') {
        refreshed.push(listLatestLibraryEntries().then(entries => entries.map(entry => entry.path)));
      }
    });
    const recovered = await uploadLibraryItems('/uploads', input, { retry: second }).finally(stop);
    expect(refreshed.length).toBeGreaterThan(0);
    for (const paths of await Promise.all(refreshed)) {
      expect(paths).toContain('/uploads/index-offline');
      expect(paths).not.toContain('/uploads/index-offline/child.txt');
    }
    expect(recovered.indexError).toBeUndefined();
    expect(recovered.items).toEqual(saved.items);
    const latest = (await listLatestLibraryEntries()).map(f => f.path);
    expect(latest).toContain('/uploads/index-offline');
    expect(latest).toContain('/uploads/index-offline/changed.txt');
    expect(latest).not.toContain('/uploads/index-offline/child.txt');
    expect(await vfs.exists('/uploads/index-offline (2)')).toBe(false);
  } finally { failure.mockRestore(); }
});

it('suggests available names without creating a missing uploads root or following links', async () => {
  await vfs.rename('/uploads', '/previous-uploads');
  try {
    const target = await inspectLibraryTarget('/uploads', 'report.pdf', false);
    expect(target).toMatchObject({ path: '/uploads/report.pdf', suggestion: 'report.pdf', canOverwrite: false });
    expect(await vfs.exists('/uploads')).toBe(false);
    const input = { files: [new File(['original'], target.suggestion)] };
    expect(await uploadLibraryItems('/uploads', input, { target })).toMatchObject({ savedCount: 1 });
    await vfs.symlink('/missing', '/uploads/report (2).pdf');
    const conflict = await inspectLibraryTarget('/uploads', 'report.pdf', false);
    expect(conflict).toMatchObject({ suggestion: 'report (3).pdf', canOverwrite: true });
    expect(await inspectLibraryTarget('/uploads', 'report.pdf', true)).toMatchObject({
      suggestion: 'report.pdf (2)', canOverwrite: false,
    });
    expect((await inspectLibraryTarget('/uploads', 'report (2).pdf', false)).canOverwrite).toBe(false);
    await expect(inspectLibraryTarget('/uploads', '../escape', false)).rejects.toThrow();
  } finally {
    if ((await vfs.readdir('/uploads')).includes('report (2).pdf')) await vfs.unlink('/uploads/report (2).pdf');
    await vfs.rm('/uploads', { recursive: true, force: true });
    await vfs.rename('/previous-uploads', '/uploads');
  }
});

it('accepts the suggested name and only replaces the original on explicit confirmation', async () => {
  const dir = '/uploads/confirmed';
  await vfs.writeFile(`${dir}/a.txt`, 'old');
  const target = await inspectLibraryTarget(dir, 'a.txt', false);
  const input = { files: [new File(['new'], 'a.txt')] };
  const copy = { files: [new File(['copy'], target.suggestion)] };
  expect(await uploadLibraryItems(dir, copy, { target })).toMatchObject({ items: [{ path: `${dir}/a (2).txt` }] });
  await expect(uploadLibraryItems(dir, copy, { target, overwrite: true })).rejects.toThrow();
  await expect(uploadLibraryItems(dir, input, { overwrite: true })).rejects.toThrow();
  expect(await vfs.readFile(target.path, 'utf8')).toBe('old');
  expect(await uploadLibraryItems(dir, input, { target, overwrite: true })).toMatchObject({ items: [{ path: target.path }] });
  expect(await vfs.readFile(target.path, 'utf8')).toBe('new');
  expect(await vfs.readFile(`${dir}/a (2).txt`, 'utf8')).toBe('copy');
  await expect(uploadLibraryItems(dir, input, { target, overwrite: true })).rejects.toThrow();
});

it('rejects a replaced destination even when the filesystem reuses its inode and timestamp', async () => {
  const dir = '/uploads/recreated';
  const time = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
  try {
    await vfs.mkdir(dir);
    const target = await inspectLibraryTarget(dir, 'item', false);
    await vfs.rmdir(dir);
    await vfs.mkdir(dir);
    await expect(uploadLibraryItems(dir, { files: [new File(['text'], 'item')] }, { target })).rejects.toThrow();
    expect(await vfs.readdir(dir)).toEqual([]);
  } finally { time.mockRestore(); }
});

it('rejects changed bytes with identical metadata and a symlink substituted during source loading', async () => {
  const dir = '/uploads/stale-file';
  const path = dir + '/a.txt';
  await vfs.writeFile(path, 'old', { mtimeMs: 1000 });
  const target = await inspectLibraryTarget(dir, 'a.txt', false);
  await vfs.writeFile(path, 'new', { mtimeMs: 1000 });
  const input = { files: [new File(['replacement'], 'a.txt')] };
  await expect(uploadLibraryItems(dir, input, { target, overwrite: true })).rejects.toThrow(/changed/);
  const confirmed = await inspectLibraryTarget(dir, 'a.txt', false);
  class Retargeted extends File {
    override async arrayBuffer() {
      await vfs.rename(path, dir + '/other');
      await vfs.symlink(dir + '/other', path);
      return super.arrayBuffer();
    }
  }
  await expect(uploadLibraryItems(dir, { files: [new Retargeted(['x'], 'a.txt')] }, {
    target: confirmed, overwrite: true,
  })).rejects.toThrow(/changed/);
  expect(await vfs.readFile(dir + '/other', 'utf8')).toBe('new');
});

it.each(['writeFile', 'saveSuperblock'] as const)('preserves the original after %s failure and retries one overwrite', async method => {
  const dir = `/uploads/rollback-${method}`;
  const path = dir + '/data.bin';
  await vfs.writeFile(path, 'old');
  const target = await inspectLibraryTarget(dir, 'data.bin', false);
  const input = { files: [new File([new Uint8Array([0, 255])], 'data.bin')] };
  const changes: string[] = [];
  const stop = vfs.onChange(event => changes.push(event.path));
  const failure = vi.spyOn(VfsFileStore.prototype, method).mockRejectedValueOnce(new Error('quota'));
  try {
    const retry = await uploadLibraryItems(dir, input, { target, overwrite: true });
    expect(retry).toMatchObject({ savedCount: 0, failedCount: 1, items: [{ error: 'quota' }] });
    expect(await vfs.readFile(path, 'utf8')).toBe('old');
    expect(await vfs.readdir(dir)).toEqual(['data.bin']);
    expect(changes).toEqual([]);
    const results = await Promise.all([1, 2].map(() => uploadLibraryItems(dir, input, { retry })));
    for (const result of results) expect(result.items).toMatchObject([{ status: 'saved', path }]);
    expect(Array.from(await vfs.readFile(path))).toEqual([0, 255]);
    expect(await vfs.readdir(dir)).toEqual(['data.bin']);
    expect([...new Set(changes)]).toEqual([path]);
  } finally {
    failure.mockRestore();
    stop();
  }
});

it('retains a partially saved numbered tree when a child directory changes during upload', async () => {
  const parent = '/uploads/partial-change';
  await vfs.mkdir(parent + '/project', { recursive: true });
  const target = await inspectLibraryTarget(parent, 'project', true);
  const root = parent + '/project (2)';
  class MovedChild extends Blob {
    override async arrayBuffer() {
      if (!await vfs.exists(root + '/moved')) {
        await vfs.rename(root + '/nested', root + '/moved');
        await vfs.mkdir(root + '/nested');
      }
      return super.arrayBuffer();
    }
  }
  const input = { name: target.suggestion, files: [
    { path: 'a.txt', file: new Blob(['saved']) },
    { path: 'nested/b.txt', file: new MovedChild(['pending']) },
  ] };
  const first = await uploadLibraryItems(parent, input, { target });
  expect(first).toMatchObject({ savedCount: 3, failedCount: 1 });
  expect(first.items[0]).toMatchObject({ path: root });
  expect(first.items[3]).toMatchObject({ status: 'failed', relativePath: 'project (2)/nested/b.txt' });
  const retries = await Promise.all([1, 2].map(() => uploadLibraryItems(parent, input, { retry: first })));
  for (const retry of retries) expect(retry).toMatchObject({ savedCount: 3, failedCount: 1 });
  expect((await vfs.readdir(parent)).sort()).toEqual(['project', 'project (2)']);
  expect(await vfs.readFile(root + '/a.txt', 'utf8')).toBe('saved');
  expect(await vfs.readdir(root + '/nested')).toEqual([]);
});

it('invalidates overwrite confirmation after a same-content write with the original timestamp', async () => {
  const dir = '/uploads/same-content';
  const path = dir + '/a.txt';
  await vfs.writeFile(path, 'old', { mtimeMs: 1000 });
  const target = await inspectLibraryTarget(dir, 'a.txt', false);
  const cloned = structuredClone(target);
  await vfs.writeFile(path, 'old', { mtimeMs: 1000 });
  const input = { files: [new File(['replacement'], 'a.txt')] };
  await expect(uploadLibraryItems(dir, input, { target, overwrite: true })).rejects.toThrow(/changed/);
  await expect(uploadLibraryItems(dir, input, { target: cloned, overwrite: true })).rejects.toThrow(/changed/);
  expect(await vfs.readFile(path, 'utf8')).toBe('old');
});

it('does not retry into a recreated nested folder even with the same inode and timestamp', async () => {
  const time = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
  try {
    const target = await inspectLibraryTarget('/uploads', 'fixed-time', true);
    const blob = new Blob(['pending']);
    vi.spyOn(blob, 'arrayBuffer').mockRejectedValueOnce(new Error('busy'));
    const input = { name: 'fixed-time', files: [{ path: 'nested/a.txt', file: blob }] };
    const first = await uploadLibraryItems('/uploads', input, { target });
    expect(first).toMatchObject({ savedCount: 2, failedCount: 1 });
    const nested = '/uploads/fixed-time/nested';
    await vfs.rmdir(nested);
    await vfs.mkdir(nested);
    const retry = await uploadLibraryItems('/uploads', input, { retry: first });
    expect(retry).toMatchObject({ savedCount: 2, failedCount: 1 });
    expect(await vfs.readdir(nested)).toEqual([]);
  } finally { time.mockRestore(); }
});

it('allows concurrent retries after a rejected retry without duplicating the saved file', async () => {
  const file = new File(['ok'], 'retry-rejection.txt');
  vi.spyOn(file, 'arrayBuffer').mockRejectedValueOnce(new Error('busy'));
  const input = { files: [file] };
  const target = await inspectLibraryTarget('/uploads', file.name, false);
  const retry = await uploadLibraryItems('/uploads', input, { target });
  expect(retry.failedCount).toBe(1);
  await expect(uploadLibraryItems('/uploads/../uploads', input, { retry })).rejects.toThrow(/Choose a folder/);
  const results = await Promise.all([1, 2].map(() => uploadLibraryItems('/uploads', input, { retry })));
  for (const result of results) expect(result.items).toMatchObject([{ path: target.path, status: 'saved' }]);
  expect(await vfs.readFile(target.path, 'utf8')).toBe('ok');
  expect(await vfs.exists('/uploads/retry-rejection (2).txt')).toBe(false);
});

it('continues numbering from the inspected name when another save takes the suggestion', async () => {
  const dir = '/uploads/numbered';
  await vfs.writeFile(`${dir}/report.pdf`, 'original');
  const target = await inspectLibraryTarget(dir, 'report.pdf', false);
  const results = await Promise.all(['a', 'b'].map(text => uploadLibraryItems(dir, {
    files: [new File([text], target.suggestion)],
  }, { target })));
  expect(results.map(result => result.savedCount)).toEqual([1, 1]);
  expect((await vfs.readdir(dir)).sort()).toEqual(['report (2).pdf', 'report (3).pdf', 'report.pdf']);
  expect(await vfs.readFile(target.path, 'utf8')).toBe('original');
});

it('keeps the original inode and bytes when metadata and all subsequent writes fail', async () => {
  const dir = '/uploads/persistent-failure';
  const path = dir + '/a.txt';
  await vfs.writeFile(path, 'original');
  await vfs.flush();
  const before = await vfs.lstat(path);
  const target = await inspectLibraryTarget(dir, 'a.txt', false);
  const input = { files: [new File(['new'], 'a.txt')] };
  const entries = await vfs.readdir('/');
  const cleanup = vi.spyOn(VfsFileStore.prototype, 'unlink').mockRejectedValue(new Error('cleanup inaccessible'));
  const write = vi.spyOn(VfsFileStore.prototype, 'writeFile');
  const flush = vi.spyOn(VfsFileStore.prototype, 'saveSuperblock').mockImplementation(async () => {
    write.mockRejectedValue(new Error('rollback inaccessible'));
    throw new Error('persistent failure');
  });
  try {
    const result = await uploadLibraryItems(dir, input, { target, overwrite: true });
    expect(result.failedCount).toBe(1);
    expect(await vfs.readFile(path, 'utf8')).toBe('original');
    expect(await vfs.lstat(path)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
    expect(await vfs.readdir(dir)).toEqual(['a.txt']);
    expect(await vfs.readdir('/')).toEqual(entries);
  } finally {
    cleanup.mockRestore();
    flush.mockRestore();
    write.mockRestore();
  }
});


it('keeps exactly the committed replacement after reopening the filesystem', async () => {
  const dir = '/uploads/reopened/nested';
  const path = dir + '/report.txt';
  await vfs.writeFile(path, 'original');
  const original = await vfs.lstat(path);
  const root = await vfs.readdir('/');
  const target = await inspectLibraryTarget(dir, 'report.txt', false);
  const input = { files: [new File(['new content'], 'report.txt')] };
  const result = await uploadLibraryItems(dir, input, { target, overwrite: true });
  expect(result.items).toMatchObject([{ path, status: 'saved' }]);
  const reopened = new FS('cebian-vfs', { db: new VfsFileStore('cebian-vfs') }).promises;
  expect(await reopened.readFile(path, 'utf8')).toBe('new content');
  expect((await reopened.lstat(path)).ino).not.toBe(original.ino);
  expect(await reopened.readdir(dir)).toEqual(['report.txt']);
  expect(await reopened.readdir('/')).toEqual(root);
});

it('does not hide a file replaced before the rest of the folder finished saving', async () => {
  const name = 'changed-during-save';
  const root = `/uploads/${name}`;
  class ChangeSibling extends Blob {
    override async arrayBuffer() {
      await vfs.writeFile(`${root}/first.txt`, 'replacement');
      return super.arrayBuffer();
    }
  }
  const target = await inspectLibraryTarget('/uploads', name, true);
  const result = await uploadLibraryItems('/uploads', { name, files: [
    { path: 'first.txt', file: new Blob(['old']) },
    { path: 'second.txt', file: new ChangeSibling(['new']) },
  ] }, { target });
  expect(result.savedCount).toBe(3);
  const { listLatestLibraryEntries } = await import('./files');
  const latest = (await listLatestLibraryEntries()).map(entry => entry.path);
  expect(latest).toContain(`${root}/first.txt`);
  expect(latest).not.toContain(`${root}/second.txt`);
});
