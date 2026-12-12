import { isLibraryImportSnapshotPath } from '@/lib/agent/folder-attachment';
import Dexie, { type EntityTable } from 'dexie';
import { getSessionLabels } from '@/lib/persistence/db';
import { isSafeRelPath, normalizePath, vfs, type VfsDirectoryIdentity } from '@/lib/persistence/vfs';
import { UPLOADS_ROOT, WORKSPACES_ROOT } from '@/lib/persistence/vfs-paths';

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
  if (!libraryRootForPath(directory)) return [];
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
}

interface LibraryUploadOptions {
  retry?: LibraryUploadResult;
}

// 保留路径的内部快照，并合并同一次失败结果触发的重复重试。
const uploadAttempts = new WeakMap<LibraryUploadResult, {
  destination: string;
  items: LibraryUploadItem[];
  plan: PlannedUpload[];
  directories: Map<string, VfsDirectoryIdentity>;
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
  localUploads: LocalUpload[],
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
      const { path, ino, directoryIdentity } = await vfs.createUniqueEntry(parent, relativePath.slice(split + 1), identity, bytes);
      if (directoryIdentity) directories.set(path, directoryIdentity);
      if (item.isDirectory) savedDirectories.set(relativePath, path);
      items.push({ ...item, status: 'saved', path });
      if (workspaceIdForPath(path)) localUploads.push({ path, ino, isDirectory: item.isDirectory });
    } catch (error) {
      items.push({ ...item, status: 'failed', error: messageForError(error) });
    }
  }
  const savedCount = items.filter(item => item.status === 'saved').length;
  return { destination, items, savedCount, failedCount: items.length - savedCount };
}

async function uploadLibraryItems(
  destination: string,
  input: LibraryUploadInput,
  { retry }: LibraryUploadOptions = {},
): Promise<LibraryUploadResult> {
  const path = normalizePath(destination);
  const plan = planUpload(input);
  const previous = retry && uploadAttempts.get(retry);
  if (retry && (
    !previous || previous.destination !== path || previous.plan.length !== plan.length ||
    previous.plan.some((item, index) =>
      item.relativePath !== plan[index].relativePath || item.valid !== plan[index].valid || item.file !== plan[index].file)
  )) {
    throw new Error('Retry requires the original upload selection and destination.');
  }
  const attempt = previous?.retry ?? (async () => {
    const directories = new Map(previous?.directories);
    let destinationError: string | undefined;
    if (plan.length > 0) {
      try {
        await validateUploadDestination(destination, path);
        if (!directories.has(path)) directories.set(path, await vfs.identifyDirectory(path));
      } catch (error) {
        destinationError = messageForError(error);
      }
    }
    const localUploads: LocalUpload[] = [];
    const result = await saveUpload(path, plan, destinationError, previous?.items ?? [], directories, localUploads);
    const root = result.items[0];
    const savedPaths = new Set(result.items.flatMap((item, index) =>
      item.status === 'saved' && !item.isDirectory && previous?.items[index]?.status !== 'saved' ? [item.path] : []));
    await uploads.transaction('rw', uploads.roots, uploads.items, async () => {
      if (localUploads.length) await uploads.items.bulkPut(localUploads);
      if ('name' in input && root?.status === 'saved') {
        const existing = previous && await uploads.roots.get(root.path);
        await uploads.roots.put({ path: root.path, ...directories.get(root.path)!,
          members: [...(existing?.members ?? []), ...savedPaths],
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
    }).catch(error => {
      // Indexing is a presentation optimization. The VFS writes already committed;
      // reporting them as failed would invite a second, numbered copy on retry.
      console.warn('[library] Latest provenance update failed', error);
    });
    uploadAttempts.set(result, { destination: path, items: result.items.map(item => ({ ...item })), plan, directories });
    return result;
  })();
  if (previous) previous.retry = attempt;
  return attempt;
}

export {
  LIBRARY_ROOTS, UPLOADS_ROOT, WORKSPACES_ROOT,
  listLatestLibraryEntries, filterLibraryFiles, listLibraryDirectory, listLibraryFiles, listLibraryTree, searchLibraryFiles,
  uploadLibraryItems, recordLocalLibraryUploads,
  type LibraryFileEntry, type LibraryUploadInput, type LibraryUploadResult,
};
