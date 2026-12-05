export interface FolderAttachment {
  type: 'folder';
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

export function isFolderRelativePath(path: string): boolean {
  return path.length > 0 && path.length <= 1024 && !/^[A-Za-z]:|[\\\u0000-\u001f]/u.test(path)
    && path.split('/').every((segment) => segment && segment !== '.' && segment !== '..');
}

export const MAX_FOLDER_BYTES = 300 * 1024 * 1024;
export const MAX_PROJECT_ARCHIVE_BYTES = 4 * 1024 * 1024;
export const MAX_FOLDER_FILES = 500;
export const FOLDER_UPLOAD_DIR = 'uploads';
