import { db } from '@/lib/persistence/db';
import { isSafeRelPath, vfs } from '@/lib/persistence/vfs';
import { isContextArchivePath, UPLOADS_ROOT, WORKSPACES_ROOT } from '@/lib/persistence/vfs-paths';
import { collectLibraryFavorites, restoreLibraryFavorites } from '@/lib/library/favorites';
import { validateFavorites, type BackupFavorite } from '@/lib/library/favorite-backup';
import { isVfsKey, vfsPathToKey, vfsKeyToPath } from '../payload-format';
import type { RestoreStrategy } from '../types';
import { restoreVfs, type CollectedVfs, type VfsIndex, type VfsRestoreResult } from './vfs';

type LibraryBackup = {
  favorites: BackupFavorite[];
  uploadDirectories: string[];
  workspaceDirectories?: string[];
};

interface CollectTreeOptions {
  /** 仅采集根目录下一级子名在此集合内的子树（用于过滤已删会话的孤儿工作区）。 */
  allowedTopSegments?: ReadonlySet<string>;
  /** 返回 true 时跳过该文件或整个子目录（用于裁剪 `.context-archive` 内部归档）。 */
  shouldSkip?: (absPath: string) => boolean;
}

async function collectTree(root: string, options?: CollectTreeOptions) {
  const directories: string[] = [];
  const tree: CollectedVfs = { files: {}, index: {} };
  async function visit(parent: string): Promise<void> {
    for (const name of await vfs.readdir(parent)) {
      if (parent === root && options?.allowedTopSegments && !options.allowedTopSegments.has(name)) {
        continue;
      }
      const path = `${parent}/${name}`;
      if (options?.shouldSkip?.(path)) continue;
      const node = await vfs.lstat(path);
      if (node.isDirectory()) {
        directories.push(path);
        await visit(path);
      } else if (node.isFile()) {
        const key = vfsPathToKey(path);
        tree.files[key] = await vfs.readFile(path) as unknown as Uint8Array;
        tree.index[key] = node.mtimeMs;
      }
    }
  }
  if ((await lstatIfPresent(root))?.isDirectory()) await visit(root);
  return { directories, ...tree };
}

/** 计算允许纳入备份的工作区顶层目录集合：存活会话 ID ∪ 资料库文件收藏引用的工作区目录。 */
async function resolveAllowedWorkspaceIds(
  favorites: readonly BackupFavorite[],
  activeSessionIds?: readonly string[],
): Promise<Set<string>> {
  const allowed = new Set<string>(
    activeSessionIds ?? (await db.sessions.toCollection().primaryKeys()),
  );
  for (const { favorite } of favorites) {
    if (favorite.kind !== 'file') continue;
    if (!favorite.path.startsWith(`${WORKSPACES_ROOT}/`)) continue;
    const segment = favorite.path.split('/')[2];
    if (segment) allowed.add(segment);
  }
  return allowed;
}

async function collectLibrary(includeWorkspaces: boolean, activeSessionIds?: readonly string[]) {
  const { records: favorites, files } = await collectLibraryFavorites();
  const uploads = await collectTree(UPLOADS_ROOT);
  const workspaces = includeWorkspaces
    ? await collectTree(WORKSPACES_ROOT, {
        allowedTopSegments: await resolveAllowedWorkspaceIds(favorites, activeSessionIds),
        shouldSkip: isContextArchivePath,
      })
    : undefined;
  const data: LibraryBackup = {
    favorites, uploadDirectories: uploads.directories,
    ...(workspaces && { workspaceDirectories: workspaces.directories }),
  };
  return { data, files, uploads, workspaces };
}

function isTreePath(path: unknown, root: string): path is string {
  return typeof path === 'string' && path.startsWith(root + '/') &&
    isSafeRelPath(path.slice(1));
}

function validateLibrary(
  value: unknown,
  files: Record<string, Uint8Array>,
  summary: { count?: number; fileCount?: number; workspaceFileCount?: number },
): value is LibraryBackup {
  if (!value || typeof value !== 'object' || !('favorites' in value) || !('uploadDirectories' in value)) {
    return false;
  }
  const { favorites, uploadDirectories } = value;
  if (!validateFavorites(favorites, files) || favorites.length !== summary.count ||
      !validateTree(UPLOADS_ROOT, uploadDirectories, files, summary.fileCount)) return false;
  const workspaceDirectories = 'workspaceDirectories' in value ? value.workspaceDirectories : undefined;
  return summary.workspaceFileCount === undefined
    ? workspaceDirectories === undefined
    : validateTree(WORKSPACES_ROOT, workspaceDirectories, files, summary.workspaceFileCount);
}

function validateTree(root: string, entries: unknown, files: Record<string, Uint8Array>, count: number | undefined) {
  if (!Array.isArray(entries) || !entries.every(path => isTreePath(path, root))) return false;
  const paths = Object.keys(files).filter(isVfsKey).map(vfsKeyToPath)
    .filter(path => path === root || path.startsWith(root + '/'));
  const uploadedFiles = new Set(paths);
  const directories = new Set<string>(entries);
  if (paths.length !== count || !paths.every(path => isTreePath(path, root))) return false;
  for (const path of [...paths, ...directories]) {
    if (uploadedFiles.has(path) && directories.has(path)) return false;
    for (let separator = path.lastIndexOf('/'); separator > 0; separator = path.lastIndexOf('/', separator - 1)) {
      if (uploadedFiles.has(path.slice(0, separator))) return false;
    }
  }
  return true;
}

async function lstatIfPresent(path: string) {
  try {
    return await vfs.lstat(path);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function canRestorePath(root: string, path: string, kind: 'file' | 'directory'): Promise<boolean> {
  const relative = path.slice(root.length + 1);
  let current = root;
  for (const segment of relative.split('/')) {
    const parent = await lstatIfPresent(current);
    if (!parent) return true;
    if (!parent.isDirectory()) return false;
    current += '/' + segment;
  }
  const existing = await lstatIfPresent(path);
  return !existing || (kind === 'directory' ? existing.isDirectory() : existing.isFile());
}

async function restoreTree(
  root: string,
  directories: string[],
  files: Record<string, Uint8Array>,
  index: VfsIndex,
  strategy: RestoreStrategy,
): Promise<VfsRestoreResult> {
  const rootNode = await lstatIfPresent(root);
  if (rootNode && !rootNode.isDirectory()) throw new Error(`Backup root is not a directory: ${root}`);
  const treeFiles: Record<string, Uint8Array> = {};
  let skipped = 0;
  for (const key of Object.keys(files)) {
    if (!isVfsKey(key)) continue;
    const path = vfsKeyToPath(key);
    if (!isTreePath(path, root)) continue;
    if (strategy === 'merge' && !await canRestorePath(root, path, 'file')) skipped++;
    else treeFiles[key] = files[key];
  }
  const result = await restoreVfs(treeFiles, index, [root], strategy, async path => {
    if (!await canRestorePath(root, path, 'file')) throw new Error(`File path changed during restore: ${path}`);
  });
  for (const path of [...new Set(directories)].sort((a, b) => a.length - b.length)) {
    if (!await canRestorePath(root, path, 'directory')) {
      skipped++;
      continue;
    }
    if (await vfs.exists(path)) continue;
    await vfs.mkdir(path, { recursive: true }, async () => {
      if (!await canRestorePath(root, path, 'directory')) throw new Error(`Directory path changed during restore: ${path}`);
    });
  }
  return { ...result, skipped: result.skipped + skipped };
}

async function restoreLibrary(
  data: LibraryBackup, files: Record<string, Uint8Array>, index: VfsIndex, strategy: RestoreStrategy,
): Promise<VfsRestoreResult> {
  const uploads = await restoreTree(UPLOADS_ROOT, data.uploadDirectories, files, index, strategy);
  const workspaces = data.workspaceDirectories
    ? await restoreTree(WORKSPACES_ROOT, data.workspaceDirectories, files, index, strategy)
    : undefined;
  await restoreLibraryFavorites(data.favorites, files, strategy);
  return workspaces ? {
    written: uploads.written + workspaces.written,
    skipped: uploads.skipped + workspaces.skipped,
    cleared: uploads.cleared + workspaces.cleared,
  } : uploads;
}

export type { LibraryBackup };
export { collectLibrary, restoreLibrary, validateLibrary };
