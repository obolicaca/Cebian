import { MAX_TEXT_FILE_SIZE, type Attachment } from './attachments';
import { isFolderRelativePath, validateFolderManifest, MAX_FOLDER_FILES, MAX_PROJECT_ARCHIVE_BYTES, type FolderAttachment } from './folder-attachment';
import { isOfficeDocument } from '@/lib/content/office-formats';
import { decodeText } from '@/lib/content/decode-text';
import { mimeFromPath } from '@/lib/content/mime';
import { readFolderUploadContents, releaseFolderUploads, retainFolderUploads } from '@/lib/persistence/folder-uploads';
import { base64ToBytes } from '@/lib/utils';

function isLocalFile(attachment: Attachment) {
  if (attachment.librarySource) return false;
  if (attachment.type === 'file') return true;
  return attachment.type === 'folder' && (attachment.singleFile === true || !!attachment.office || attachment.archive !== undefined);
}

function checkAttachmentPaths(paths: string[] | undefined, files: { path: string }[]) {
  if (paths === undefined) return;
  if (!Array.isArray(paths) || paths.length !== files.length || files.some((file, i) => file.path !== paths[i])) {
    throw Error('Invalid attachment manifest');
  }
}

async function readStagedContents(folder: FolderAttachment) {
  const [retained] = await retainFolderUploads([folder]);
  try {
    const contents = await readFolderUploadContents(retained);
    checkAttachmentPaths(folder.paths, contents.files);
    return contents;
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
  if (folder.uploadId !== undefined) {
    const { files, officeText, originalArchive } = await readStagedContents(folder);
    if (originalArchive) return { bytes: originalArchive };
    if (files.length !== 1 || files[0].path !== folder.name) throw Error('Attachment unavailable');
    return { bytes: files[0].blob, extracted: officeText };
  }
  if (folder.fileCount !== 1 || (folder.paths && (folder.paths.length !== 1 || folder.paths[0] !== folder.name))) {
    throw Error('Invalid attachment manifest');
  }
  if (folder.files?.length !== 1 || folder.files[0].path !== folder.name) throw Error('Attachment unavailable');
  return { bytes: decodeBytes(folder.files[0].data, MAX_PROJECT_ARCHIVE_BYTES) };
}

interface AttachmentFile {
  file: File;
  extracted?: string;
  format?: 'text' | 'markdown';
}

function extractedMarkdown(name: string, text: string): AttachmentFile {
  if (!text.trim()) throw Error('Missing document content');
  return { file: new File([text], name.replace(/\.[^.]+$/u, '') + '.md', { type: 'text/markdown' }), format: 'markdown' };
}

async function readAttachmentFile(attachment: Attachment): Promise<AttachmentFile> {
  if (!isLocalFile(attachment)) throw Error('Attachment unavailable');
  if (attachment.type === 'file') {
    if (typeof attachment.content !== 'string') throw Error('Attachment unavailable');
    const bytes = attachment.originalBytes === undefined ? undefined : decodeBytes(attachment.originalBytes, MAX_TEXT_FILE_SIZE);
    if (bytes && decodeText(bytes) !== attachment.content) throw Error('Attachment content changed');
    // 旧草稿可能只保留了提取正文。纯文本格式的原始文档仍按原扩展名保存。
    if (!bytes && isOfficeDocument(attachment.name) && !/\.(ipynb|rtf|drawio|fods|mhtml?|eml)$/iu.test(attachment.name)) {
      return extractedMarkdown(attachment.name, attachment.content);
    }
    return { file: new File([bytes ?? attachment.content], attachment.name, { type: attachment.mimeType }), format: bytes ? undefined : 'text' };
  }
  if (attachment.type !== 'folder') throw Error('Attachment unavailable');
  // 只有完整的内联解析文件可兜底，office.preview 可能已经截断。
  if (attachment.office && attachment.uploadId === undefined && attachment.archive === undefined &&
    attachment.files?.length === 1 && attachment.files[0].path === attachment.office.textPath &&
    attachment.office.textPath !== attachment.name && isOfficeDocument(attachment.name)) {
    const { files } = readInlineContents(attachment);
    validateFolderManifest(attachment.name, files);
    return extractedMarkdown(attachment.name, await files[0].blob.text());
  }
  const { bytes, extracted } = await readSingleFile(attachment);
  return { file: new File([bytes], attachment.name, { type: mimeFromPath(attachment.name) }), extracted };
}

function canPreviewLocalAttachment(attachment: Attachment) {
  return !attachment.librarySource && (attachment.type === 'file' || attachment.type === 'folder');
}

function readInlineContents(folder: FolderAttachment) {
  if (!Array.isArray(folder.files) || folder.files.length !== folder.fileCount || folder.files.length > MAX_FOLDER_FILES) {
    throw Error('Invalid attachment manifest');
  }
  checkAttachmentPaths(folder.paths, folder.files);
  let remaining = MAX_PROJECT_ARCHIVE_BYTES;
  const files = folder.files.map(({ path, data }) => {
    const bytes = decodeBytes(data, remaining);
    remaining -= bytes.length;
    return { path, blob: new Blob([bytes], { type: mimeFromPath(path) }) };
  });
  return { files, officeEntries: undefined };
}

async function readAttachmentFolder(folder: Attachment) {
  if (folder.type !== 'folder' || folder.librarySource || isLocalFile(folder)) throw Error('Attachment unavailable');
  const { files, officeEntries } = folder.uploadId === undefined ? readInlineContents(folder) : await readStagedContents(folder);
  validateFolderManifest(folder.name, files);
  const texts = new Map(officeEntries?.map(entry => [entry.path, entry.text]));
  const caches = new Set<string>();
  if (folder.officeEntries?.length) {
    const blobs = new Map(files.map(file => [file.path, file.blob]));
    for (const { path, textPath } of folder.officeEntries) {
      if (!textPath || path === textPath || !blobs.has(path)) continue;
      const cache = blobs.get(textPath);
      if (!cache) continue;
      caches.add(textPath);
      if (folder.uploadId === undefined) texts.set(path, await cache.text());
    }
  }
  const originals = files.filter(file => !caches.has(file.path));
  if (!originals.length) throw Error('Attachment unavailable');
  return {
    name: folder.name,
    files: originals.map(({ path, blob }) => ({ path, blob, extracted: texts.get(path) })),
  };
}

export { isLocalFile, canPreviewLocalAttachment, readAttachmentFile, readAttachmentFolder };

export type { AttachmentFile };
