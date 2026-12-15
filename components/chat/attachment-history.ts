import { MAX_ATTACHMENT_COUNT, type Attachment } from '@/lib/agent/attachments';
import { releaseFolderUploads } from '@/lib/persistence/folder-uploads';

async function trimLibraryHistory(removed: Map<string, Attachment>, ids: WeakMap<Attachment, string>) {
  if (removed.size <= MAX_ATTACHMENT_COUNT) return;
  const library = [...removed].filter(([, attachment]) => attachment.librarySource);
  const evicted = library.slice(0, -MAX_ATTACHMENT_COUNT);
  for (const [id, attachment] of evicted) {
    removed.delete(id);
    ids.delete(attachment);
  }
  await releaseFolderUploads(evicted.map(([, attachment]) => attachment));
}

function restoreAttachmentOrder(
  current: Attachment[], restored: Attachment[], activeIds: ReadonlySet<string>, ids: WeakMap<Attachment, string>,
) {
  const attachments = [...current, ...restored];
  if (!restored.some(attachment => attachment.librarySource)) return attachments;
  const order = new Map(Array.from(activeIds, (id, index) => [id, index]));
  // 尚未插入 token 的附件排在末尾，稳定排序保留它们的相对顺序。
  const position = (attachment: Attachment) => order.get(ids.get(attachment) ?? '') ?? order.size;
  return attachments.sort((a, b) => position(a) - position(b));
}

export { restoreAttachmentOrder, trimLibraryHistory };
