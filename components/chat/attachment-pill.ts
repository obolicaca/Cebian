import { t } from '@/lib/i18n';
import type { InlineAttachment } from '@/lib/agent/attachment-tokens';
import type { Attachment } from '@/lib/agent/attachments';
import { compactTabText } from '@/lib/agent/tab-references';
import { showDialog } from '@/lib/ui/dialog';
import { extensionForMime } from '@/lib/content/mime';
import { attachPillPreview } from './tab-preview';

export const ATTACHMENT_LABEL_CLASS = 'min-w-0 max-w-[12ch] truncate';

export function attachmentPillClass(type: Attachment['type']) {
  if (type === 'element' || type === 'recording') {
    return 'chat-inline-pill bg-amber-500/10 text-amber-600 dark:text-amber-400';
  }
  return 'chat-inline-pill'
    + (type === 'image' ? ' bg-purple-500/10 text-purple-500 cursor-pointer' : ' bg-success/10 text-success');
}

export function attachmentName(att: InlineAttachment) {
  return att.name || t(att.type === 'image' && att.source === 'screenshot' ? 'chat.attachments.screenshot' : 'chat.attachments.image');
}

export function imageAttachmentSrc(att: Extract<InlineAttachment, { type: 'image' }>) {
  return `data:${att.mimeType};base64,${att.data}`;
}

export function previewImageAttachment(
  att: Extract<InlineAttachment, { type: 'image' }>,
  { onEdit, allowDownload }: { onEdit?: () => void; allowDownload?: boolean } = {},
) {
  const alt = attachmentName(att);
  const basename = alt.replace(/[\\/:*?"<>|]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 180) || 'image';
  const downloadName = allowDownload
    ? (/\.[a-z0-9]+$/i.test(basename) ? basename : basename + '.' + extensionForMime(att.mimeType))
    : undefined;
  showDialog('image-preview', { src: imageAttachmentSrc(att), alt, onEdit, downloadName });
}

export function attachAttachmentPreview(anchor: HTMLElement, name: string, content = '', hint?: string) {
  if (content.trim() && /\.(?:md|markdown)$/i.test(name)) {
    return attachPillPreview(anchor, content, hint, undefined, 'full');
  }
  const preview = compactTabText(content.slice(0, 600), 280);
  return attachPillPreview(anchor, preview, hint ? `${name} · ${hint}` : name);
}
