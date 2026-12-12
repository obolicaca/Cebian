import { LIBRARY_IMPORT_DIR, FOLDER_UPLOAD_DIR, MAX_PROJECT_ARCHIVE_BYTES, MAX_FOLDER_FILES, isFolderRelativePath, type FolderAttachment } from '@/lib/agent/folder-attachment';
import { readFolderUploadContents } from '@/lib/persistence/folder-uploads';
import { recordLocalLibraryUploads } from '@/lib/library/files';
import { vfs } from '@/lib/persistence/vfs';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { base64ToBytes, isValidSessionId } from '@/lib/utils';
import { unpackProjectArchive } from './project-archive';
import { OFFICE_PREVIEW_CHARS } from '@/lib/content/office-formats';

function decodeFiles(folder: FolderAttachment) {
  if (typeof folder.archive === 'string' && !folder.files) {
    if (folder.archive.length > Math.ceil(MAX_PROJECT_ARCHIVE_BYTES / 3) * 4) throw new Error('Project archive exceeds the upload limit');
    return unpackProjectArchive(base64ToBytes(folder.archive), folder.name);
  }
  if (!Array.isArray(folder.files) || !folder.files.length || folder.files.length > MAX_FOLDER_FILES) {
    throw new Error('Invalid folder attachment');
  }
  const paths = new Set<string>();
  let size = 0;
  return folder.files.map(({ path, data }) => {
    if (typeof path !== 'string' || !isFolderRelativePath(path) || paths.has(path) ||
        typeof data !== 'string' || data.length > Math.ceil(MAX_PROJECT_ARCHIVE_BYTES / 3) * 4) {
      throw new Error('Invalid folder attachment file');
    }
    paths.add(path);
    const bytes = base64ToBytes(data);
    size += bytes.byteLength;
    if (size > MAX_PROJECT_ARCHIVE_BYTES) throw new Error('Inline folder attachment exceeds the size limit');
    return { path, bytes };
  });
}

export async function saveFolderAttachment(sessionId: string, folder: FolderAttachment, written: string[]): Promise<FolderAttachment> {
  if (!isValidSessionId(sessionId) || typeof folder.name !== 'string' || !isFolderRelativePath(folder.name) || folder.name.includes('/')) {
    throw new Error('Invalid folder attachment');
  }
  const { files, officeText, officeEntries } = folder.uploadId === undefined
    ? { files: await decodeFiles(folder), officeText: undefined, officeEntries: undefined }
    : await readFolderUploadContents(folder);
  const workspacePath = `${folder.libraryImport ? LIBRARY_IMPORT_DIR : FOLDER_UPLOAD_DIR}/${crypto.randomUUID()}`;
  const root = `${workspaceRootForSession(sessionId)}/${workspacePath}`;
  try {
    for (const file of files) {
      const bytes = 'blob' in file ? new Uint8Array(await file.blob.arrayBuffer()) : file.bytes;
      await vfs.writeFile(`${root}/${file.path}`, bytes);
    }
    const office = officeText === undefined ? undefined
      : { preview: officeText.slice(0, OFFICE_PREVIEW_CHARS), textPath: 'parsed.md' };
    if (officeText !== undefined && office) await vfs.writeFile(`${root}/${office.textPath}`, officeText, 'utf8');
    const parsed = [];
    for (const [index, entry] of (officeEntries ?? []).entries()) {
      if (entry.text === undefined) {
        parsed.push({ path: entry.path, error: entry.error });
        continue;
      }
      let cacheName = `office-extract-${index + 1}.md`;
      while (files.some(({ path }) => path === cacheName || path.startsWith(cacheName + '/'))) {
        cacheName = `office-extract-${crypto.randomUUID()}.md`;
      }
      await vfs.writeFile(`${root}/${cacheName}`, entry.text, 'utf8');
      parsed.push({ path: entry.path, textPath: cacheName });
    }
    // 返回工作区路径前落盘目录索引，确保浏览器立即退出后仍能读取历史附件。
    await vfs.flush();
    const localPaths = new Set([root]);
    for (const { path } of files) {
      let current = `${root}/${path}`;
      while (current !== root && !localPaths.has(current)) {
        localPaths.add(current);
        current = current.slice(0, current.lastIndexOf('/'));
      }
    }
    if (office) localPaths.add(`${root}/${office.textPath}`);
    for (const entry of parsed) {
      if (entry.textPath) localPaths.add(`${root}/${entry.textPath}`);
    }
    await recordLocalLibraryUploads([...localPaths]).catch(error => console.warn('[library] Could not record attachment sources', error));
    written.push(root);
    return { type: 'folder', name: folder.name, fileCount: files.length, workspacePath, ...(office ? { office } : {}),
      ...(parsed.length ? { officeEntries: parsed } : {}) };
  } catch (error) {
    await vfs.rm(root, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
