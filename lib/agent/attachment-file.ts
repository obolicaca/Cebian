import { MAX_TEXT_FILE_SIZE, type Attachment } from './attachments';
import { isFolderRelativePath, MAX_PROJECT_ARCHIVE_BYTES, type FolderAttachment } from './folder-attachment';
import { decodeText } from '@/lib/content/decode-text';
import { mimeFromPath } from '@/lib/content/mime';
import { readFolderUploadContents, releaseFolderUploads, retainFolderUploads } from '@/lib/persistence/folder-uploads';
import { base64ToBytes } from '@/lib/utils';

function isLocalFile(attachment: Attachment) {
  if (attachment.librarySource) return false;
  if (attachment.type === 'file') return true;
  return attachment.type === 'folder' && (attachment.singleFile === true || !!attachment.office || attachment.archive !== undefined);
}

async function readStagedFile(folder: FolderAttachment) {
  const [retained] = await retainFolderUploads([folder]);
  try {
    const { files, officeText, originalArchive } = await readFolderUploadContents(retained);
    if (folder.paths && (folder.paths.length !== files.length || files.some((file, i) => file.path !== folder.paths?.[i]))) {
      throw Error('Invalid attachment manifest');
    }
    if (originalArchive) return { bytes: originalArchive };
    if (files.length !== 1 || files[0].path !== folder.name) throw Error('Attachment unavailable');
    return { bytes: files[0].blob, extracted: officeText };
  } finally {
    await releaseFolderUploads([retained]);
  }
}

function decodeBytes(data: string, limit: number) {
  if (typeof data !== 'string' || data.length > Math.ceil(limit / 3) * 4) throw Error('Invalid attachment bytes');
  const bytes = new Uint8Array(base64ToBytes(data));
  if (bytes.length > limit) throw Error('Invalid attachment bytes');
  return bytes;
}

async function readSingleFile(folder: FolderAttachment): Promise<{ bytes: BlobPart; extracted?: string }> {
  if (!isFolderRelativePath(folder.name) || folder.name.includes('/')) throw Error('Invalid attachment name');
  if (folder.archive !== undefined) {
    if (folder.uploadId !== undefined || folder.files || folder.fileCount !== 0) throw Error('Invalid archive');
    return { bytes: decodeBytes(folder.archive, MAX_PROJECT_ARCHIVE_BYTES) };
  }
  if (folder.uploadId !== undefined) return readStagedFile(folder);
  if (folder.fileCount !== 1 || (folder.paths && (folder.paths.length !== 1 || folder.paths[0] !== folder.name))) {
    throw Error('Invalid attachment manifest');
  }
  if (folder.files?.length !== 1 || folder.files[0].path !== folder.name) throw Error('Attachment unavailable');
  return { bytes: decodeBytes(folder.files[0].data, MAX_PROJECT_ARCHIVE_BYTES) };
}

async function readAttachmentFile(attachment: Attachment): Promise<{ file: File; extracted?: string }> {
  if (!isLocalFile(attachment)) throw Error('Attachment unavailable');
  if (attachment.type === 'file') {
    if (typeof attachment.content !== 'string') throw Error('Attachment unavailable');
    const bytes = attachment.originalBytes === undefined ? undefined : decodeBytes(attachment.originalBytes, MAX_TEXT_FILE_SIZE);
    if (bytes && decodeText(bytes) !== attachment.content) throw Error('Attachment content changed');
    return { file: new File([bytes ?? attachment.content], attachment.name, { type: attachment.mimeType }) };
  }
  if (attachment.type !== 'folder') throw Error('Attachment unavailable');
  const { bytes, extracted } = await readSingleFile(attachment);
  return { file: new File([bytes], attachment.name, { type: mimeFromPath(attachment.name) }), extracted };
}

export { isLocalFile, readAttachmentFile };
