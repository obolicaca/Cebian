import type { LibraryPick } from './LibraryPicker';
import { readFileAttachment, readFolderAttachment } from './read-composer-attachment';
import type { CopiedFolder } from '@/lib/agent/attachment-tokens';
import { MAX_ATTACHMENT_COUNT, planFileIntake, type Attachment } from '@/lib/agent/attachments';
import { FOLDER_UPLOAD_DIR, LIBRARY_IMPORT_DIR, MAX_FOLDER_BYTES, MAX_FOLDER_FILES, MAX_PROJECT_ARCHIVE_BYTES, isFolderRelativePath } from '@/lib/agent/folder-attachment';
import { snippetQuoteToken } from '@/lib/agent/quote-tokens';
import { mimeFromPath } from '@/lib/content/mime';
import { t } from '@/lib/i18n';
import { releaseFolderUploads, stageFolderUpload } from '@/lib/persistence/folder-uploads';
import { isSafeRelPath, vfs } from '@/lib/persistence/vfs';
import { CEBIAN_HOME, WORKSPACES_ROOT } from '@/lib/persistence/vfs-paths';
import { formatBytes, isValidSessionId } from '@/lib/utils';

async function readWorkspaceFile(full: string, maxBytes: number) {
  const bytes = await vfs.readRegularFile(full, maxBytes);
  if (typeof bytes === 'string') throw Error(t('chat.composer.readFileFailed', [full]));
  return new File([new Uint8Array(bytes)], full.split('/').pop()!, { type: mimeFromPath(full) });
}

async function readWorkspaceFolder(path: string, maxBytes: number, signal: AbortSignal, excluded = new Set<string>()) {
  const files: { path: string; file: File }[] = [];
  let size = 0;
  const limit = () => Error(t('chat.composer.folderLimit', [MAX_FOLDER_FILES, formatBytes(maxBytes)]));
  const visit = async (dir: string) => {
    await vfs.identifyDirectory(dir);
    for (const child of (await vfs.readdir(dir)).sort()) {
      signal.throwIfAborted();
      const full = `${dir}/${child}`;
      const relative = full.slice(path.length + 1);
      if (!isFolderRelativePath(relative)) throw Error(t('chat.composer.folderReadFailed'));
      if (excluded.has(relative)) continue;
      const stat = await vfs.lstat(full);
      if (stat.isDirectory()) { await visit(full); continue; }
      if (!stat.isFile()) throw Error(t('chat.composer.readFileFailed', [full]));
      if (files.length >= MAX_FOLDER_FILES || size + stat.size > maxBytes) throw limit();
      const file = await readWorkspaceFile(full, maxBytes - size);
      size += file.size;
      files.push({ path: relative, file });
    }
  };
  await visit(path);
  if (!files.length) throw Error(t('chat.composer.emptyFolder'));
  return files;
}

async function restoreCopiedFolder(folder: CopiedFolder, taskDraft: boolean, signal: AbortSignal) {
  const path = folder.path ?? '';
  const archivePrefix = `${CEBIAN_HOME}/library/snapshots/`;
  const archived = path.startsWith(archivePrefix) ? path.slice(archivePrefix.length).split('/')[0] : undefined;
  if (archived !== undefined && !isValidSessionId(archived)) throw Error(t('chat.composer.folderReadFailed'));
  const workspace = archived ? path.slice(archivePrefix.length + archived.length) : path;
  const [sessionId, ...upload] = workspace.slice(WORKSPACES_ROOT.length + 1).split('/');
  const uploadId = upload.pop();
  const parent = upload.join('/');
  if (!workspace.startsWith(WORKSPACES_ROOT + '/') || !isValidSessionId(sessionId) || !isValidSessionId(uploadId)
    || (parent !== FOLDER_UPLOAD_DIR && parent !== LIBRARY_IMPORT_DIR)) throw Error(t('chat.composer.folderReadFailed'));

  const { officeTextPath, officeEntries } = folder;
  const cached = new Set([officeTextPath, ...(officeEntries ?? []).map(entry => entry.textPath)]
    .filter((entry): entry is string => typeof entry === 'string' && isFolderRelativePath(entry)));
  const files = await readWorkspaceFolder(path, taskDraft ? MAX_PROJECT_ARCHIVE_BYTES : MAX_FOLDER_BYTES, signal, cached);
  signal.throwIfAborted();
  if (taskDraft) return readFolderAttachment(folder.name, files, signal, true);
  const readCache = async (relative?: string) => {
    if (!relative || !cached.has(relative)) return undefined;
    return (await readWorkspaceFile(`${path}/${relative}`, MAX_FOLDER_BYTES)).text();
  };
  const officeText = await readCache(officeTextPath);
  const extracted = [];
  for (const entry of officeEntries ?? []) {
    signal.throwIfAborted();
    if (files.some(file => file.path === entry.path)) {
      extracted.push({ path: entry.path, text: await readCache(entry.textPath), error: entry.error });
    }
  }
  signal.throwIfAborted();
  return stageFolderUpload(folder.name, files, officeText, extracted.length ? extracted : undefined);
}

async function statLibraryItem(path: string, name: string | undefined) {
  if (!isSafeRelPath(path.slice(1)) || !/^\/(?:uploads|workspaces)\//u.test(path) || path.split('/').pop() !== name) {
    throw Error(t('chat.composer.readFileFailed', [path]));
  }
  await vfs.identifyDirectory(path.slice(0, path.lastIndexOf('/')));
  return vfs.lstat(path);
}

async function resolveLibraryOriginal(attachment: Attachment) {
  const source = attachment.librarySource;
  if (!source || attachment.type === 'element' || attachment.type === 'recording') return;
  const stat = await statLibraryItem(source.path, attachment.name).catch(() => undefined);
  if (source.kind === 'file' && stat?.isFile()) return source.path;
  if (source.kind === 'folder' && attachment.type === 'folder' && stat?.isDirectory()) return source.path;
  throw Error(t('chat.composer.originalUnavailable'));
}

/** No draft mutations until the whole selection has been copied and validated. */
export async function prepareLibraryDraft(picks: readonly LibraryPick[], options: {
  slots: number; images: boolean; taskDraft?: boolean; signal: AbortSignal;
}) {
  const { signal, taskDraft = false } = options;
  const attachments: Attachment[] = [];
  const tokens: string[] = [];
  const maxBytes = taskDraft ? MAX_PROJECT_ARCHIVE_BYTES : MAX_FOLDER_BYTES;
  let item = '';
  try {
    for (const pick of picks) {
      signal.throwIfAborted();
      if (pick.kind === 'snippet') {
        tokens.push(snippetQuoteToken(pick.title, pick.text, pick.source));
        continue;
      }
      const { path, name } = pick;
      item = path;
      if (attachments.length >= options.slots) throw Error(t('chat.composer.maxAttachments', [MAX_ATTACHMENT_COUNT]));
      const stat = await statLibraryItem(path, name);
      let attachment: Attachment;
      if (pick.kind === 'file') {
        if (!stat.isFile()) throw Error(t('chat.composer.readFileFailed', [path]));
        const classify = (file: Pick<File, 'type' | 'size' | 'name'>) => {
          const plan = planFileIntake([file], { remaining: 1, supportsImage: options.images, office: !taskDraft, workspaceFiles: !taskDraft });
          const rejection = plan.rejected[0];
          if (rejection) throw Error(rejection.reason === 'too-large' ? t('chat.composer.fileTooLarge', [name, formatBytes(rejection.maxSize)]) : rejection.reason === 'no-image-model' ? t('chat.composer.modelNoImage') : t('chat.composer.unsupportedFileType', [name]));
          return plan.accepted[0].kind;
        };
        classify({ name, type: mimeFromPath(path), size: stat.size });
        signal.throwIfAborted();
        const file = await readWorkspaceFile(path, maxBytes);
        attachment = await readFileAttachment(file, classify(file), 'upload', signal);
      } else {
        if (!stat.isDirectory()) throw Error(t('chat.composer.folderReadFailed'));
        const files = await readWorkspaceFolder(path, maxBytes, signal);
        attachment = await readFolderAttachment(name, files, signal, taskDraft);
      }
      attachment.librarySource = { kind: pick.kind, path };
      if (attachment.type === 'folder') attachment.libraryImport = true;
      attachments.push(attachment);
    }
    signal.throwIfAborted();
    return { attachments, tokens };
  } catch (error) {
    await releaseFolderUploads(attachments);
    signal.throwIfAborted();
    throw Error(`${item}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export { resolveLibraryOriginal, restoreCopiedFolder };
