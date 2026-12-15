import { isValidSessionId } from '@/lib/utils';

export interface FolderAttachment {
  type: 'folder';
  libraryImport?: true;
  /** 用户按单文件选取，暂存结构与文件夹共用。 */
  singleFile?: true;
  name: string;
  fileCount: number;
  files?: { path: string; data: string }[];
  uploadId?: string;
  paths?: string[];
  archive?: string;
  workspacePath?: string;
  office?: { preview: string; textPath: string };
  officeEntries?: { path: string; textPath?: string; error?: string }[];
}

export type FolderOfficeMetadata = Pick<FolderAttachment, 'officeEntries'> & { officeTextPath?: string };

export function isFolderRelativePath(path: string): boolean {
  return path.length > 0 && path.length <= 1024 && !/^[A-Za-z]:|[\\\u0000-\u001f]/u.test(path)
    && path.split('/').every((segment) => segment && segment !== '.' && segment !== '..');
}

export const MAX_FOLDER_BYTES = 300 * 1024 * 1024;
export const MAX_PROJECT_ARCHIVE_BYTES = 4 * 1024 * 1024;
export const MAX_FOLDER_FILES = 500;
export const FOLDER_UPLOAD_DIR = 'uploads';

export const LIBRARY_IMPORT_DIR = `${FOLDER_UPLOAD_DIR}/.library-imports`;
/** Reserved snapshot namespace. Only Latest (including its search) should filter it. */
export function isLibraryImportSnapshotPath(path: string): boolean {
  const [, root, session, uploads, marker, copy] = path.split('/');
  return path.startsWith('/') && root === 'workspaces' && isValidSessionId(session) &&
    `${uploads}/${marker}` === LIBRARY_IMPORT_DIR && (copy === undefined || isValidSessionId(copy));
}

export function validateFolderManifest(name: string, files: { path: string }[]) {
  if (typeof name !== 'string' || !isFolderRelativePath(name) || name.includes('/')
    || !Array.isArray(files) || !files.length || files.length > MAX_FOLDER_FILES) throw Error('Invalid folder manifest');
  const paths = new Set(files.map(file => file.path));
  if (paths.size !== files.length) throw Error('Duplicate attachment path');
  for (const path of paths) {
    if (typeof path !== 'string' || !isFolderRelativePath(path)) throw Error('Invalid attachment path');
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
      if (paths.has(path.slice(0, slash))) throw Error('Conflicting attachment paths');
    }
  }
}
