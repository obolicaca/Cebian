import { isLibraryImportSnapshotPath } from '@/lib/agent/folder-attachment';
import Dexie, { type EntityTable } from 'dexie';
import { getSessionLabels } from '@/lib/persistence/db';
import { isSafeRelPath, vfs, VfsTargetChanged, type VfsDirectoryIdentity } from '@/lib/persistence/vfs';
import { isContextArchivePath, isShellOutputsPath, normalizePath, UPLOADS_ROOT, WORKSPACES_ROOT } from '@/lib/persistence/vfs-paths';

interface LibraryFileEntry {
  path: string;
  name: string;
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
  sessionId?: string;
  sessionTitle?: string;
  localUpload?: true;
}

const LIBRARY_ROOTS = [UPLOADS_ROOT, WORKSPACES_ROOT] as const;

// Only uploads with recorded provenance can collapse entries in Latest. Existing VFS
// directories (including old imports) deliberately retain their flat file listing.
interface FolderUpload extends VfsDirectoryIdentity {
  path: string;
  members: string[];
  indexedItems?: true;
}
type LocalUpload = { path: string; ino: number; isDirectory: boolean };
const uploads = new Dexie('cebian-library-uploads') as Dexie & {
  roots: EntityTable<FolderUpload, 'path'>;
  items: EntityTable<LocalUpload, 'path'>;
};
uploads.version(1).stores({ roots: 'path' });
uploads.version(2).stores({ roots: 'path', items: 'path' });

vfs.onChange(event => {
  if (event.kind === 'write') return;
  const previous = event.kind === 'rename' ? event.oldPath : event.path;
  if (!libraryRootForPath(previous)) return;
  void uploads.transaction('rw', uploads.items, uploads.roots, async () => {
    const descendants = await uploads.items.where('path').startsWith(previous + '/').toArray();
    const root = await uploads.items.get(previous);
    const records = root ? [root, ...descendants] : descendants;
    await uploads.items.bulkDelete(records.map(record => record.path));
    if (event.kind === 'rename' && libraryRootForPath(event.path)) {
      await uploads.items.bulkPut(records.map(record => ({ ...record, path: event.path + record.path.slice(previous.length) })));
    }
    const ancestors = [];
    for (let path = previous; libraryRootForPath(path); path = path.slice(0, path.lastIndexOf('/'))) {
      ancestors.push(path);
    }
    for (const folder of await uploads.roots.bulkGet(ancestors)) {
      if (!folder) continue;
      const members = folder.members.filter(member => member !== previous && !member.startsWith(previous + '/'));
      if (members.length !== folder.members.length) await uploads.roots.update(folder.path, { members });
    }
  }).catch(error => console.warn('[library] Could not update upload sources', error));
});

async function recordLocalLibraryUploads(paths: readonly string[]) {
  const records = await Promise.all(paths.map(async path => {
    const stat = await vfs.lstat(path);
    return { path, ino: stat.ino, isDirectory: stat.isDirectory() };
  }));
  await uploads.items.bulkPut(records);
}

async function listLatestLibraryEntries(): Promise<LibraryFileEntry[]> {
  const entries = await readLibraryTree('latest');
  const folders = new Map((await uploads.roots.toArray().catch(() => [])).map(root => [root.path, root]));
  const visibleRoots = new Set<string>();
  const members = new Set<string>();
  for (const entry of entries) {
    const root = folders.get(entry.path);
    if (!root || !entry.isDirectory) continue;
    const identity = await vfs.identifyDirectory(root.path).catch(error => {
      if (!isUnavailablePath(error)) throw error;
    });
    if (identity?.ino !== root.ino || identity.mtimeMs !== root.mtimeMs) continue;
    visibleRoots.add(root.path);
    for (const path of root.members) members.add(path);
  }
  return labelEntries(entries.filter(entry => entry.isDirectory ? visibleRoots.has(entry.path) : !members.has(entry.path)));
}

function libraryRootForPath(path: string) {
  return LIBRARY_ROOTS.find(root => path === root || path.startsWith(root + '/'));
}

function workspaceIdForPath(path: string) {
  return path.startsWith(WORKSPACES_ROOT + '/') ? path.split('/')[2] : undefined;
}

function toLibraryEntry(path: string, info: Awaited<ReturnType<typeof vfs.lstat>>): LibraryFileEntry | undefined {
  if (isContextArchivePath(path) || isShellOutputsPath(path)) return;
  if (!info.isDirectory() && !info.isFile()) return;
  const sessionId = workspaceIdForPath(path);
  return {
    path,
    name: path.slice(path.lastIndexOf('/') + 1),
    isDirectory: info.isDirectory(),
    size: info.size,
    mtimeMs: info.mtimeMs,
    ...(sessionId ? { sessionId } : {}),
    ...(path.startsWith(UPLOADS_ROOT + '/') ? { localUpload: true as const } : {}),
  };
}

function isUnavailablePath(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(String(error.code));
}

async function readEntries(path: string): Promise<LibraryFileEntry[]> {
  const entries = await vfs.readDirectoryEntries(path).catch(error => {
    if (isUnavailablePath(error)) return [];
    throw error;
  });
  return entries.map(({ path, stat }) => toLibraryEntry(path, stat)).filter(entry => entry !== undefined);
}

async function labelEntries(entries: LibraryFileEntry[]): Promise<LibraryFileEntry[]> {
  const ids = [...new Set(entries.flatMap(entry => entry.sessionId ? [entry.sessionId] : []))];
  const workspaceEntries = entries.filter(entry => entry.sessionId && !entry.localUpload);
  const candidates = new Set<string>();
  for (const { path } of workspaceEntries) {
    let prefix = path;
    while (prefix.startsWith(WORKSPACES_ROOT + '/')) {
      candidates.add(prefix);
      prefix = prefix.slice(0, prefix.lastIndexOf('/'));
    }
  }
  const [sessionLabels, uploaded, uploadedFolders] = await Promise.all([
    getSessionLabels(ids),
    uploads.items.bulkGet(workspaceEntries.map(entry => entry.path)).catch(() => []),
    uploads.roots.bulkGet([...candidates]).catch(() => []),
  ]);
  const labels = new Map(sessionLabels.map(row => [row.id, row.title]));
  const legacyMembers = new Set<string>();
  await Promise.all(uploadedFolders.flatMap(folder => folder && !folder.indexedItems ? [vfs.identifyDirectory(folder.path).then(identity => {
    if (identity.ino !== folder.ino || identity.mtimeMs !== folder.mtimeMs) return;
    legacyMembers.add(folder.path);
    for (const member of folder.members) legacyMembers.add(member);
  }, () => {})] : []));
  await Promise.all(workspaceEntries.map(async (entry, index) => {
    const record = uploaded[index];
    if (record && record.isDirectory === entry.isDirectory) {
      const stat = await vfs.lstat(entry.path).catch(() => undefined);
      if (stat?.ino === record.ino && stat.mtimeMs === entry.mtimeMs) entry.localUpload = true;
    } else if (legacyMembers.has(entry.path)) entry.localUpload = true;
  }));
  for (const entry of entries) {
    const title = entry.sessionId && labels.get(entry.sessionId);
    if (title !== undefined && entry.sessionId) entry.sessionTitle = title;
  }
  return entries;
}

async function listLibraryDirectory(path: string, scope?: 'latest'): Promise<LibraryFileEntry[]> {
  const directory = normalizePath(path);
  if (directory === '/') {
    const roots = await Promise.all(LIBRARY_ROOTS.map(async root => {
      const stat = await vfs.lstat(root).catch(error => {
        if (!isUnavailablePath(error)) throw error;
      });
      return stat?.isDirectory() ? toLibraryEntry(root, stat) : undefined;
    }));
    return roots.filter(entry => entry !== undefined);
  }
  if (!libraryRootForPath(directory) || isContextArchivePath(directory) || isShellOutputsPath(directory)) return [];
  return labelEntries(forScope(await readEntries(directory), scope));
}

function forScope(entries: LibraryFileEntry[], scope?: 'latest') {
  return scope === 'latest' ? entries.filter(entry => !isLibraryImportSnapshotPath(entry.path)) : entries;
}

async function readLibraryTree(scope?: 'latest'): Promise<LibraryFileEntry[]> {
  const entries = new Map<string, LibraryFileEntry>();
  const directories = (await listLibraryDirectory('/')).map(entry => entry.path);
  while (directories.length > 0) {
    const directory = directories.pop()!;
    for (const entry of await readEntries(directory)) {
      if (entry.isDirectory) directories.push(entry.path);
      entries.set(entry.path, entry);
    }
  }
  return forScope([...entries.values()], scope).sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
}

async function listLibraryTree(scope?: 'latest'): Promise<LibraryFileEntry[]> {
  return labelEntries(await readLibraryTree(scope));
}

async function listLibraryFiles(): Promise<LibraryFileEntry[]> {
  return labelEntries((await readLibraryTree()).filter(entry => !entry.isDirectory));
}

/** 允许页面传入当前界面的「本地上传」文案。 */
function filterLibraryFiles(entries: LibraryFileEntry[], query: string, uploadLabel = 'Local upload'): LibraryFileEntry[] {
  const term = query.trim().toLowerCase();
  if (!term) return entries;
  return entries.filter(entry => {
    const source = entry.localUpload ? uploadLabel : entry.sessionTitle ?? entry.sessionId ?? '';
    return [entry.path, entry.name, source].some(value => value.toLowerCase().includes(term));
  });
}

async function searchLibraryFiles(query: string, uploadLabel?: string): Promise<LibraryFileEntry[]> {
  return filterLibraryFiles(await listLibraryFiles(), query, uploadLabel);
}

type LibraryUploadInput =
  | { files: File[] }
  | { name: string; files: { path: string; file: Blob }[]; directories?: string[] };

type LibraryUploadItem = { relativePath: string; isDirectory: boolean } & (
  | { status: 'saved'; path: string }
  | { status: 'failed'; error: string }
);

interface LibraryUploadResult {
  destination: string;
  items: LibraryUploadItem[];
  savedCount: number;
  failedCount: number;
  indexError?: string;
}

type LibraryTarget = Readonly<Awaited<ReturnType<typeof vfs.inspectEntry>>>;
const inspectedTargets = new WeakSet<LibraryTarget>();

type PendingIndexEntry = LocalUpload & { identity: VfsDirectoryIdentity };

interface LibraryUploadOptions {
  target?: LibraryTarget;
  overwrite?: boolean;
  retry?: LibraryUploadResult;
}

// 保留路径的内部快照，并合并同一次失败结果触发的重复重试。
const uploadAttempts = new WeakMap<LibraryUploadResult, {
  destination: string;
  items: LibraryUploadItem[];
  plan: PlannedUpload[];
  target?: LibraryTarget;
  overwrite: boolean;
  directories: Map<string, VfsDirectoryIdentity>;
  pendingIndex: PendingIndexEntry[];
  retry?: Promise<LibraryUploadResult>;
}>();

async function validateUploadDestination(raw: string, destination: string): Promise<void> {
  const root = libraryRootForPath(destination);
  if (!raw.startsWith('/') || raw.split('/').includes('..') || !root ||
    !isSafeRelPath(destination.slice(1)) || destination === WORKSPACES_ROOT) {
    throw new Error('Choose a folder in Uploads or a conversation workspace.');
  }
  const sessionId = workspaceIdForPath(destination);
  if (sessionId && (await getSessionLabels([sessionId])).length === 0) {
    throw new Error('The destination conversation is unavailable.');
  }
}

async function inspectLibraryTarget(destination: string, name: string, isDirectory: boolean): Promise<LibraryTarget> {
  const path = normalizePath(destination);
  await validateUploadDestination(destination, path);
  if (!isSafeRelPath(name) || name.includes('/') || !name.trim()) throw new Error('Invalid upload name.');
  const target = await vfs.inspectEntry(path, name, isDirectory);
  inspectedTargets.add(target);
  return Object.freeze(target);
}

interface PlannedUpload {
  relativePath: string;
  valid: boolean;
  file?: Blob;
}

function planUpload(input: LibraryUploadInput): PlannedUpload[] {
  const validName = (name: string) => isSafeRelPath(name) && !name.includes('/');
  if (!('name' in input)) {
    return input.files.map(file => ({ relativePath: file.name, valid: validName(file.name), file }));
  }
  const { name, files } = input;
  const rootValid = validName(name);
  const plan: PlannedUpload[] = [{ relativePath: name, valid: rootValid }];
  const directories = new Set<string>([name]);
  function addDirectories(parts: string[]) {
    let relativePath = name;
    for (const part of parts) {
      relativePath += '/' + part;
      if (directories.has(relativePath)) continue;
      directories.add(relativePath);
      plan.push({ relativePath, valid: true });
    }
  }
  for (const path of input.directories ?? []) {
    if (rootValid && isSafeRelPath(path)) addDirectories(path.split('/'));
    else plan.push({ relativePath: name + '/' + path, valid: false });
  }
  for (const { path, file } of files) {
    const valid = rootValid && isSafeRelPath(path);
    if (valid) addDirectories(path.split('/').slice(0, -1));
    plan.push({ relativePath: name + '/' + path, valid, file });
  }
  return plan;
}

function messageForError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function saveUpload(
  destination: string,
  plan: PlannedUpload[],
  destinationError: string | undefined,
  previous: LibraryUploadItem[],
  directories: Map<string, VfsDirectoryIdentity>,
  localUploads: PendingIndexEntry[],
  target: LibraryTarget | undefined,
  overwrite: boolean,
): Promise<LibraryUploadResult> {
  const items: LibraryUploadItem[] = [];
  const savedDirectories = new Map<string, string>();
  for (const [index, { relativePath, valid, file }] of plan.entries()) {
    const existing = previous[index];
    if (existing?.status === 'saved') {
      if (existing.isDirectory) savedDirectories.set(relativePath, existing.path);
      items.push({ ...existing });
      continue;
    }
    const item = { relativePath, isDirectory: file === undefined };
    try {
      if (!valid) throw new Error('Invalid upload path.');
      if (destinationError !== undefined) throw new Error(destinationError);
      const split = relativePath.lastIndexOf('/');
      const parent = split === -1 ? destination : savedDirectories.get(relativePath.slice(0, split));
      const identity = parent && directories.get(parent);
      if (!parent || !identity) throw new Error('The parent directory was not saved.');
      const bytes = file === undefined ? undefined : new Uint8Array(await file.arrayBuffer());
      const { path, ino, identity: savedIdentity } = overwrite && target && bytes
        ? await vfs.replaceRegularFile(target, bytes)
        : await vfs.createUniqueEntry(parent, relativePath.slice(split + 1), identity, bytes, index === 0 ? target?.name : undefined);
      if (item.isDirectory) directories.set(path, savedIdentity);
      if (item.isDirectory) savedDirectories.set(relativePath, path);
      items.push({ ...item, status: 'saved', path });
      localUploads.push({ path, ino, isDirectory: item.isDirectory, identity: savedIdentity });
    } catch (error) {
      // 根项已提交后必须返回部分结果，重试才能继续使用实际分配的目录。
      if (target && index === 0 && error instanceof VfsTargetChanged) throw error;
      items.push({ ...item, status: 'failed', error: messageForError(error) });
    }
  }
  const savedCount = items.filter(item => item.status === 'saved').length;
  return { destination, items, savedCount, failedCount: items.length - savedCount };
}

async function indexUploads(path: string, entries: PendingIndexEntry[], rootPath?: string) {
  const rootIdentity = rootPath ? entries.find(entry => entry.path === rootPath)?.identity : undefined;
  if (!entries.length || (rootPath && !rootIdentity)) return;
  const savedPaths = new Set(entries.filter(item => !item.isDirectory).map(item => item.path));
  await uploads.transaction('rw', uploads.roots, uploads.items, async () => {
    if (workspaceIdForPath(path) && entries.length) {
      await uploads.items.bulkPut(entries.map(({ path, ino, isDirectory }) => ({ path, ino, isDirectory })));
    }
    if (rootPath && rootIdentity) {
      const existing = await uploads.roots.get(rootPath);
      const members = existing?.ino === rootIdentity.ino && existing.mtimeMs === rootIdentity.mtimeMs ? existing.members : [];
      await uploads.roots.put({ path: rootPath, ...rootIdentity,
        members: [...new Set([...members, ...savedPaths])],
        indexedItems: true,
      });
    }
    // A separately uploaded file can reuse a removed member's exact path. Only
    // ancestor records can own such a path; do not rescan unrelated uploads.
    if (savedPaths.size) {
      const parts = path.slice(1).split('/');
      const ancestors = parts.map((_, index) => '/' + parts.slice(0, index + 1).join('/'));
      for (const ancestor of await uploads.roots.bulkGet(ancestors)) {
        if (!ancestor) continue;
        const members = ancestor.members.filter(member => !savedPaths.has(member));
        if (members.length !== ancestor.members.length) await uploads.roots.update(ancestor.path, { members });
      }
    }
  });
}

async function uploadLibraryItems(
  destination: string,
  input: LibraryUploadInput,
  options: LibraryUploadOptions = {},
): Promise<LibraryUploadResult> {
  const path = normalizePath(destination);
  const plan = planUpload(input);
  const { retry } = options;
  const previous = retry && uploadAttempts.get(retry);
  if (retry && (
    !previous || previous.destination !== path || previous.plan.length !== plan.length ||
    previous.plan.some((item, index) =>
      item.relativePath !== plan[index].relativePath || item.valid !== plan[index].valid || item.file !== plan[index].file)
  )) {
    throw new Error('Retry requires the original upload selection and destination.');
  }
  const target = previous ? previous.target : options.target;
  const overwrite = previous ? previous.overwrite : options.overwrite === true;
  if (overwrite && !target?.canOverwrite) throw new Error('Confirm a regular file before overwriting.');
  if (target) {
    const folder = 'name' in input;
    const name = plan[0]?.relativePath;
    if (!inspectedTargets.has(target) || (!folder && plan.length !== 1) || folder !== target.isDirectory || !plan[0]?.valid ||
      target.parent !== path || target.path !== `${path}/${target.name}` ||
      (target.name !== name && (overwrite || name !== target.suggestion))) {
      throw new VfsTargetChanged(target.path);
    }
  }
  if (previous?.retry) return previous.retry;
  const attempt = (async () => {
    const directories = new Map(previous?.directories);
    let destinationError: string | undefined;
    if (plan.length > 0) {
      try {
        await validateUploadDestination(destination, path);
        if (!directories.has(path)) directories.set(path, target?.directory ?? await vfs.identifyDirectory(path, !!target));
      } catch (error) {
        if (target && previous?.items[0]?.status !== 'saved') throw error;
        destinationError = messageForError(error);
      }
    }
    const localUploads: PendingIndexEntry[] = [];
    const result = await saveUpload(path, plan, destinationError, previous?.items ?? [], directories, localUploads, target, overwrite);
    const root = result.items[0];
    const rootPath = root?.status === 'saved' && root.isDirectory ? root.path : undefined;
    const pending = [...(previous?.pendingIndex ?? []), ...localUploads];
    if (rootPath && pending.length && !pending.some(entry => entry.path === rootPath)) {
      const identity = directories.get(rootPath)!;
      pending.push({ path: rootPath, ino: identity.ino, isDirectory: true, identity });
    }
    try {
      if (pending.length) {
        await vfs.withCurrentEntries(pending, entries => indexUploads(path, entries, rootPath));
      }
    } catch (error) {
      // 文件已经落盘，重试时仅补写尚未提交的索引记录。
      result.indexError = messageForError(error) || 'Could not update the library index.';
    }
    if (previous?.pendingIndex.length && !result.indexError) {
      vfs.notifyMetadataChange(root?.status === 'saved' ? root.path : path);
    }
    uploadAttempts.set(result, {
      destination: path, items: result.items.map(item => ({ ...item })), plan, directories, target, overwrite,
      pendingIndex: result.indexError ? pending : [],
    });
    return result;
  })();
  if (!previous) return attempt;
  previous.retry = attempt.catch(error => {
    delete previous.retry;
    throw error;
  });
  return previous.retry;
}

export {
  LIBRARY_ROOTS, UPLOADS_ROOT, WORKSPACES_ROOT,
  listLatestLibraryEntries, filterLibraryFiles, listLibraryDirectory, listLibraryFiles, listLibraryTree, searchLibraryFiles,
  inspectLibraryTarget, type LibraryTarget, uploadLibraryItems, recordLocalLibraryUploads,
  type LibraryFileEntry, type LibraryUploadInput, type LibraryUploadResult,
};
