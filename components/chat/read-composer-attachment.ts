import type { Attachment, FileIntakeKind, ImageAttachment } from '@/lib/agent/attachments';
import type { FolderAttachment } from '@/lib/agent/folder-attachment';
import { releaseFolderUploads, stageFolderUpload } from '@/lib/persistence/folder-uploads';
import { parseOfficeDocument } from '@/lib/content/parse-office-document';
import { isOfficeDocument } from '@/lib/content/office-formats';
import { t } from '@/lib/i18n';
import { toast } from 'sonner';
import { decodeText } from '@/lib/content/decode-text';
import { bytesToBase64 } from '@/lib/utils';

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
    reader.readAsDataURL(file);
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
    return { ...attachment, singleFile: true };
  }
  if (kind === 'text') {
    // 只读一次，避免两次读取之间源文件发生变化。
    const bytes = new Uint8Array(await file.arrayBuffer());
    const content = decodeText(bytes);
    const encoded = new TextEncoder().encode(content);
    const lossless = encoded.length === bytes.length && encoded.every((byte, i) => byte === bytes[i]);
    return {
      type: 'file', content, name: file.name, mimeType: file.type || 'text/plain', size: file.size,
      ...(!lossless ? { originalBytes: bytesToBase64(bytes) } : {}),
    };
  }
  if (kind === 'workspace-file') {
    const attachment = await readFolderAttachment(file.name, [{ path: file.name, file }], signal, false);
    return { ...attachment, singleFile: true };
  }
  if (kind === 'archive' && /\.(?:rar|7z)$/iu.test(file.name)) {
    const { readChatPackedArchive } = await import('@/lib/content/read-chat-packed-archive');
    const files = await readChatPackedArchive(file);
    signal.throwIfAborted();
    const attachment = await stageFolderUpload(file.name, files, undefined, undefined, file.slice());
    if (signal.aborted) {
      await releaseFolderUploads([attachment]);
      signal.throwIfAborted();
    }
    return { ...attachment, singleFile: true };
  }
  const data = (await readDataUrl(file)).split(',', 2)[1] ?? '';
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
      path, data: (await readDataUrl(file)).split(',', 2)[1],
    }))),
  } : await stageFolderUpload(name, files, undefined, officeEntries);
}
