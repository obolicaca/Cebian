import Dexie, { type Table } from 'dexie';
import { isFolderRelativePath, MAX_FOLDER_BYTES, MAX_FOLDER_FILES, type FolderAttachment } from '@/lib/agent/folder-attachment';
import { isValidSessionId } from '@/lib/utils';
import { OFFICE_PREVIEW_CHARS } from '@/lib/content/office-formats';

interface FolderUpload {
  id: string;
  name: string;
  files: { path: string; blob: Blob }[];
  officeText?: string;
  /** RAR / 7z 在选取时已展开，原件仅供本地预览。 */
  originalArchive?: Blob;
  officeEntries?: { path: string; error?: string; text?: string }[];
}

interface UploadReference {
  id: string;
  folderId: string;
}

const uploads = new Dexie('cebian-folder-uploads');
uploads.version(1).stores({ folders: 'id', references: 'id, folderId' });
const folders: Table<FolderUpload, string> = uploads.table('folders');
const references: Table<UploadReference, string> = uploads.table('references');
const uploadsInitialized = 'folderUploadsInitialized';

function validateFiles(files: FolderUpload['files']): void {
  if (!files.length || files.length > MAX_FOLDER_FILES) throw new Error('Invalid folder attachment');
  const paths = new Set<string>();
  let total = 0;
  for (const { path, blob } of files) {
    if (!isFolderRelativePath(path) || paths.has(path) || !(blob instanceof Blob)) {
      throw new Error('Invalid folder attachment file');
    }
    paths.add(path);
    total += blob.size;
    if (total > MAX_FOLDER_BYTES) throw new Error('Folder attachment exceeds the size limit');
  }
}

// 草稿与队列都只在浏览器会话内存活。浏览器重启后才可以清理遗留引用。
export async function initializeFolderUploads(): Promise<void> {
  const storage = globalThis.chrome?.storage?.session;
  const locks = globalThis.navigator?.locks;
  if (!storage || !locks) return;
  await locks.request('cebian-folder-uploads-initialize', async () => {
    if ((await storage.get(uploadsInitialized))[uploadsInitialized]) return;
    await uploads.transaction('rw', folders, references, async () => {
      await references.clear();
      await folders.clear();
    });
    await storage.set({ [uploadsInitialized]: true });
  });
}

export async function stageFolderUpload(
  name: string, files: readonly { path: string; file: Blob }[], officeText?: string,
  officeEntries?: FolderUpload['officeEntries'], originalArchive?: Blob,
): Promise<FolderAttachment> {
  const blobs = files.map(({ path, file }) => ({ path, blob: file.slice() }));
  validateFiles(blobs);
  await initializeFolderUploads();
  const id = crypto.randomUUID();
  await uploads.transaction('rw', folders, references, async () => {
    await folders.add({ id, name, files: blobs, officeText, officeEntries, originalArchive });
    await references.add({ id, folderId: id });
  });
  return {
    type: 'folder', name, fileCount: files.length, uploadId: id, paths: blobs.map(({ path }) => path),
    ...(officeText !== undefined ? { office: { preview: officeText.slice(0, OFFICE_PREVIEW_CHARS), textPath: 'parsed.md' } } : {}),
  };
}

// 每次发送独立持有引用，确认丢失后重试也不会共用队列引用。
export async function retainFolderUploads<T extends { type: string; uploadId?: string }>(attachments: T[]): Promise<T[]> {
  if (!attachments.some(attachment => attachment.type === 'folder' && attachment.uploadId !== undefined)) return attachments;
  return uploads.transaction('rw', references, async () => {
    const retained: T[] = [];
    for (const attachment of attachments) {
      if (attachment.type !== 'folder' || attachment.uploadId === undefined) {
        retained.push(attachment);
        continue;
      }
      const existing = await references.get(attachment.uploadId);
      if (!existing) throw new Error('Folder upload is unavailable. Select the folder again.');
      const id = crypto.randomUUID();
      await references.add({ id, folderId: existing.folderId });
      retained.push({ ...attachment, uploadId: id });
    }
    return retained;
  });
}

export async function readFolderUploadContents(folder: FolderAttachment): Promise<Pick<FolderUpload, 'files' | 'officeText' | 'officeEntries' | 'originalArchive'>> {
  const { uploadId } = folder;
  if (typeof uploadId !== 'string' || !isValidSessionId(uploadId) || folder.files || folder.archive !== undefined) {
    throw new Error('Invalid folder upload reference');
  }
  const upload = await uploads.transaction('r', folders, references, async () => {
    const reference = await references.get(uploadId);
    return reference ? folders.get(reference.folderId) : undefined;
  });
  if (!upload || upload.name !== folder.name || upload.files.length !== folder.fileCount) {
    throw new Error('Folder upload is unavailable. Select the folder again.');
  }
  validateFiles(upload.files);
  return { files: upload.files, officeText: upload.officeText, officeEntries: upload.officeEntries, originalArchive: upload.originalArchive };
}

export async function readFolderUpload(folder: FolderAttachment): Promise<FolderUpload['files']> {
  return (await readFolderUploadContents(folder)).files;
}

export async function releaseFolderUploads(attachments: readonly { type: string; uploadId?: string }[]): Promise<void> {
  const ids = attachments.flatMap(({ type, uploadId }) => type === 'folder' && typeof uploadId === 'string' && isValidSessionId(uploadId)
    ? [uploadId] : []);
  if (!ids.length) return;
  await uploads.transaction('rw', folders, references, async () => {
    const dropped = await references.bulkGet(ids);
    await references.bulkDelete(ids);
    for (const id of new Set(dropped.flatMap(reference => reference ? [reference.folderId] : []))) {
      if (!(await references.where('folderId').equals(id).count())) await folders.delete(id);
    }
  }).catch(error => console.warn('[folder-upload] failed to release files:', error));
}
