import type { Attachment, FileIntakeKind, ImageAttachment } from '@/lib/agent/attachments';
import type { FolderAttachment } from '@/lib/agent/folder-attachment';
import { releaseFolderUploads, stageFolderUpload } from '@/lib/persistence/folder-uploads';
import { parseOfficeDocument } from '@/lib/content/parse-office-document';
import { isOfficeDocument } from '@/lib/content/office-formats';
import { t } from '@/lib/i18n';
import { toast } from 'sonner';
/** FileReader 的 Promise 包装。文本用 `readAsText` 而不是 `file.text()`：前者会按 BOM
 *  识别 UTF-16，后者固定按 UTF-8 解码。 */
function readFile(file: File, as: 'text' | 'dataUrl'): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
    if (as === 'text') reader.readAsText(file);
    else reader.readAsDataURL(file);
  });
}

/** 读取文件内容并转成附件。读取失败时 reject，由调用方逐项提示。 */
export async function readFileAttachment(file: File, kind: FileIntakeKind, source: Exclude<ImageAttachment['source'], 'screenshot'>, signal: AbortSignal): Promise<Attachment> {
  if (kind === 'document') {
    const text = await parseOfficeDocument(file.name, file, signal);
    signal.throwIfAborted();
    const attachment = await stageFolderUpload(file.name, [{ path: file.name, file }], text);
    if (signal.aborted) {
      await releaseFolderUploads([attachment]);
      signal.throwIfAborted();
    }
    return attachment;
  }
  if (kind === 'text') {
    return { type: 'file', content: await readFile(file, 'text'), name: file.name, mimeType: file.type || 'text/plain', size: file.size };
  }
  if (kind === 'workspace-file') {
    return readFolderAttachment(file.name, [{ path: file.name, file }], signal, false);
  }
  if (kind === 'archive' && /\.(?:rar|7z)$/iu.test(file.name)) {
    const { readChatPackedArchive } = await import('@/lib/content/read-chat-packed-archive');
    const files = await readChatPackedArchive(file);
    signal.throwIfAborted();
    const attachment = await stageFolderUpload(file.name, files);
    if (signal.aborted) {
      await releaseFolderUploads([attachment]);
      signal.throwIfAborted();
    }
    return attachment;
  }
  const data = (await readFile(file, 'dataUrl')).split(',', 2)[1] ?? '';
  if (kind === 'archive') return { type: 'folder', name: file.name, fileCount: 0, archive: data };
  return { type: 'image', source, data, mimeType: file.type || 'image/png', name: file.name || undefined };
}

export async function readFolderAttachment(name: string, files: readonly { path: string; file: File }[], signal: AbortSignal, taskDraft: boolean): Promise<FolderAttachment> {
  // 后台已支持内联目录。任务跨浏览器重启保存文件字节，聊天继续用临时引用。
  const officeEntries: { path: string; error?: string; text?: string }[] = [];
  if (!taskDraft) {
    for (const { path, file } of files) {
      if (!isOfficeDocument(path)) continue;
      try {
        officeEntries.push({ path, text: await parseOfficeDocument(path, file, signal) });
      } catch (error) {
        signal.throwIfAborted();
        officeEntries.push({ path, error: error instanceof Error ? error.message : 'officeParse' });
        toast.error(t('chat.composer.readFileFailed', [path]));
      }
    }
    signal.throwIfAborted();
  }
  return taskDraft ? {
    type: 'folder', name, fileCount: files.length,
    files: await Promise.all(files.map(async ({ path, file }) => ({
      path, data: (await readFile(file, 'dataUrl')).split(',', 2)[1],
    }))),
  } : await stageFolderUpload(name, files, undefined, officeEntries);
}
