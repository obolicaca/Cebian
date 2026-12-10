import type { LibraryPick } from './LibraryPicker';
import { readFileAttachment, readFolderAttachment } from './read-composer-attachment';
import { MAX_ATTACHMENT_COUNT, planFileIntake, type Attachment } from '@/lib/agent/attachments';
import { MAX_FOLDER_BYTES, MAX_FOLDER_FILES, MAX_PROJECT_ARCHIVE_BYTES, isFolderRelativePath } from '@/lib/agent/folder-attachment';
import { snippetQuoteToken } from '@/lib/agent/quote-tokens';
import { mimeFromPath } from '@/lib/content/mime';
import { t } from '@/lib/i18n';
import { releaseFolderUploads } from '@/lib/persistence/folder-uploads';
import { isSafeRelPath, vfs } from '@/lib/persistence/vfs';
import { formatBytes } from '@/lib/utils';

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
        tokens.push(snippetQuoteToken(pick.title, pick.text));
        continue;
      }
      const { path, name } = pick;
      item = path;
      if (attachments.length >= options.slots) throw Error(t('chat.composer.maxAttachments', [MAX_ATTACHMENT_COUNT]));
      if (!isSafeRelPath(path.slice(1)) || !/^\/(?:uploads|workspaces)\//u.test(path) || path.split('/').pop() !== name) throw Error(t('chat.composer.readFileFailed', [path]));
      const parent = path.slice(0, path.lastIndexOf('/'));
      await vfs.identifyDirectory(parent); // reject symlink ancestors
      const stat = await vfs.lstat(path);
      const load = async (full: string) => {
        item = full;
        signal.throwIfAborted();
        const bytes = await vfs.readRegularFile(full, maxBytes);
        if (typeof bytes === 'string') throw Error(t('chat.composer.readFileFailed', [full]));
        return new File([new Uint8Array(bytes)], full.split('/').pop()!, { type: mimeFromPath(full) });
      };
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
        const file = await load(path);
        attachment = await readFileAttachment(file, classify(file), 'upload', signal);
      } else {
        if (!stat.isDirectory()) throw Error(t('chat.composer.folderReadFailed'));
        const files: { path: string; file: File }[] = [];
        let size = 0;
        const limit = () => Error(t('chat.composer.folderLimit', [MAX_FOLDER_FILES, formatBytes(maxBytes)]));
        const visit = async (dir: string) => {
          await vfs.identifyDirectory(dir);
          for (const child of (await vfs.readdir(dir)).sort()) {
            const full = `${dir}/${child}`;
            item = full;
            const relative = full.slice(path.length + 1);
            if (!isFolderRelativePath(relative)) throw Error(t('chat.composer.folderReadFailed'));
            signal.throwIfAborted();
            const info = await vfs.lstat(full);
            if (info.isDirectory()) { await visit(full); continue; }
            if (!info.isFile()) throw Error(t('chat.composer.readFileFailed', [full]));
            if (files.length >= MAX_FOLDER_FILES || size + info.size > maxBytes) throw limit();
            const file = await load(full);
            size += file.size;
            if (size > maxBytes) throw limit();
            files.push({ path: relative, file });
          }
        };
        await visit(path);
        item = path;
        if (!files.length) throw Error(t('chat.composer.emptyFolder'));
        attachment = await readFolderAttachment(name, files, signal, taskDraft);
      }
      attachments.push(attachment.type === 'folder' ? { ...attachment, libraryImport: true } : attachment);
    }
    signal.throwIfAborted();
    return { attachments, tokens };
  } catch (error) {
    await releaseFolderUploads(attachments);
    signal.throwIfAborted();
    throw Error(`${item}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
