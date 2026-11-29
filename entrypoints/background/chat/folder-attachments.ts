import { FOLDER_UPLOAD_DIR, MAX_FOLDER_BYTES, MAX_FOLDER_FILES, isFolderRelativePath, type FolderAttachment } from '@/lib/agent/folder-attachment';
import { vfs } from '@/lib/persistence/vfs';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { base64ToBytes, isValidSessionId } from '@/lib/utils';
import { unpackProjectZip } from './project-zip';

function decodeFiles(folder: FolderAttachment) {
  if (typeof folder.archive === 'string' && !folder.files) {
    if (folder.archive.length > Math.ceil(MAX_FOLDER_BYTES / 3) * 4) throw new Error('ZIP exceeds the upload limit');
    return unpackProjectZip(base64ToBytes(folder.archive));
  }
  if (!Array.isArray(folder.files) || !folder.files.length || folder.files.length > MAX_FOLDER_FILES) {
    throw new Error('Invalid folder attachment');
  }
  const paths = new Set<string>();
  let size = 0;
  return folder.files.map(({ path, data }) => {
    if (typeof path !== 'string' || !isFolderRelativePath(path) || paths.has(path) ||
        typeof data !== 'string' || data.length > Math.ceil(MAX_FOLDER_BYTES / 3) * 4) {
      throw new Error('Invalid folder attachment file');
    }
    paths.add(path);
    const bytes = base64ToBytes(data);
    size += bytes.byteLength;
    if (size > MAX_FOLDER_BYTES) throw new Error('Folder attachment exceeds the size limit');
    return { path, bytes };
  });
}

export async function saveFolderAttachment(sessionId: string, folder: FolderAttachment, written: string[]): Promise<FolderAttachment> {
  if (!isValidSessionId(sessionId) || typeof folder.name !== 'string' || !isFolderRelativePath(folder.name) || folder.name.includes('/')) {
    throw new Error('Invalid folder attachment');
  }
  const files = await decodeFiles(folder);
  const workspacePath = `${FOLDER_UPLOAD_DIR}/${crypto.randomUUID()}`;
  const root = `${workspaceRootForSession(sessionId)}/${workspacePath}`;
  try {
    for (const { path, bytes } of files) await vfs.writeFile(`${root}/${path}`, bytes);
    written.push(root);
    return { type: 'folder', name: folder.name, fileCount: files.length, workspacePath };
  } catch (error) {
    await vfs.rm(root, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
