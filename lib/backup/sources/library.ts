import { isSafeRelPath, vfs } from '@/lib/persistence/vfs';
import { UPLOADS_ROOT } from '@/lib/persistence/vfs-paths';
import { collectLibraryFavorites, restoreLibraryFavorites } from '@/lib/library/favorites';
import { validateFavorites, type BackupFavorite } from '@/lib/library/favorite-backup';
import { isVfsKey, LIBRARY_ROOTS, vfsPathToKey, vfsKeyToPath } from '../payload-format';
import type { RestoreStrategy } from '../types';
import { restoreVfs, type CollectedVfs, type VfsIndex, type VfsRestoreResult } from './vfs';

type LibraryBackup = {
  favorites: BackupFavorite[];
  uploadDirectories: string[];
};

async function collectLibrary() {
  const { records: favorites, files } = await collectLibraryFavorites();
  const uploadDirectories: string[] = [];
  const uploads: CollectedVfs = { files: {}, index: {} };
  async function visit(parent: string): Promise<void> {
    for (const name of await vfs.readdir(parent)) {
      const path = `${parent}/${name}`;
      const node = await vfs.lstat(path);
      if (node.isDirectory()) {
        uploadDirectories.push(path);
        await visit(path);
      } else if (node.isFile()) {
        const key = vfsPathToKey(path);
        uploads.files[key] = await vfs.readFile(path) as unknown as Uint8Array;
        uploads.index[key] = node.mtimeMs;
      }
    }
  }
  if ((await lstatIfPresent(UPLOADS_ROOT))?.isDirectory()) await visit(UPLOADS_ROOT);
  const data: LibraryBackup = { favorites, uploadDirectories };
  return { data, files, uploads };
}

function isUploadPath(path: unknown): path is string {
  return typeof path === 'string' && path.startsWith(UPLOADS_ROOT + '/') &&
    isSafeRelPath(path.slice(1));
}

function validateLibrary(
  value: unknown,
  files: Record<string, Uint8Array>,
  summary: { count?: number; fileCount?: number },
): value is LibraryBackup {
  if (!value || typeof value !== 'object' || !('favorites' in value) || !('uploadDirectories' in value)) {
    return false;
  }
  const { favorites, uploadDirectories } = value;
  if (!validateFavorites(favorites, files) || favorites.length !== summary.count ||
      !Array.isArray(uploadDirectories) || !uploadDirectories.every(isUploadPath)) return false;
  const paths = Object.keys(files).filter(isVfsKey).map(vfsKeyToPath)
    .filter(path => path === UPLOADS_ROOT || path.startsWith(UPLOADS_ROOT + '/'));
  const uploadedFiles = new Set(paths);
  const directories = new Set(uploadDirectories);
  if (paths.length !== summary.fileCount || !paths.every(isUploadPath)) return false;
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

async function canRestoreUpload(path: string, kind: 'file' | 'directory'): Promise<boolean> {
  const relative = path.slice(UPLOADS_ROOT.length + 1);
  let current = UPLOADS_ROOT;
  for (const segment of relative.split('/')) {
    const parent = await lstatIfPresent(current);
    if (!parent) return true;
    if (!parent.isDirectory()) return false;
    current += '/' + segment;
  }
  const existing = await lstatIfPresent(path);
  return !existing || (kind === 'directory' ? existing.isDirectory() : existing.isFile());
}

async function restoreLibrary(
  data: LibraryBackup,
  files: Record<string, Uint8Array>,
  index: VfsIndex,
  strategy: RestoreStrategy,
): Promise<VfsRestoreResult> {
  const root = await lstatIfPresent(UPLOADS_ROOT);
  if (root && !root.isDirectory()) throw new Error('Library uploads root is not a directory');
  const uploads: Record<string, Uint8Array> = {};
  let skipped = 0;
  for (const key of Object.keys(files)) {
    if (!isVfsKey(key)) continue;
    const path = vfsKeyToPath(key);
    if (!isUploadPath(path)) continue;
    if (strategy === 'merge' && !await canRestoreUpload(path, 'file')) skipped++;
    else uploads[key] = files[key];
  }
  const result = await restoreVfs(uploads, index, LIBRARY_ROOTS, strategy, async path => {
    if (!await canRestoreUpload(path, 'file')) throw new Error(`Upload path changed during restore: ${path}`);
  });
  const directories = [...new Set(data.uploadDirectories)].sort((a, b) => a.length - b.length);
  for (const path of directories) {
    if (await vfs.exists(path) || !await canRestoreUpload(path, 'directory')) continue;
    await vfs.mkdir(path, { recursive: true }, async () => {
      if (!await canRestoreUpload(path, 'directory')) throw new Error(`Upload path changed during restore: ${path}`);
    });
  }
  await restoreLibraryFavorites(data.favorites, files, strategy);
  return { ...result, skipped: result.skipped + skipped };
}

export type { LibraryBackup };
export { collectLibrary, restoreLibrary, validateLibrary };
