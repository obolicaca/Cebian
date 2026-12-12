import { MAX_IMAGE_SIZE, MAX_RECORDING_SIZE, MAX_TEXT_FILE_SIZE, planFileIntake, type ElementAttachment, type ImageAttachment, type RecordingAttachment, type TextFileAttachment } from './attachments';
import { isFolderRelativePath, MAX_FOLDER_FILES, type FolderOfficeMetadata } from './folder-attachment';
import { displayQuotedText } from './quote-tokens';
import { describeTabReferences } from './tab-references';

export type InlineAttachment = ImageAttachment | TextFileAttachment;
export interface CopiedFolder extends FolderOfficeMetadata {
  type: 'folder';
  name: string;
  path?: string;
}
export type CopyableAttachment = InlineAttachment | RecordingAttachment | ElementAttachment | CopiedFolder;

export function copiedAttachmentLabel(attachment: CopyableAttachment | undefined): string {
  const label = attachment?.type === 'element' ? attachment.selector : attachment?.name;
  return typeof label === 'string' ? label : '';
}

export function attachmentToken(id: string): string {
  return `⟦cebian-attachment:${id}⟧`;
}

export function findAttachmentTokens(text: string) {
  return Array.from(text.matchAll(/⟦cebian-attachment:([a-f0-9-]{36})⟧/g), (match) => ({
    id: match[1],
    from: match.index,
    to: match.index + match[0].length,
  }));
}

export function describeAttachmentTokens(text: string, names: ReadonlyMap<string, string>): string {
  return findAttachmentTokens(text).reverse().reduce((result, { id, from, to }) =>
    result.slice(0, from) + (names.get(id) ?? '') + result.slice(to), text);
}

export function describeCopiedChatText(text: string, attachments: ReadonlyMap<string, CopyableAttachment>): string {
  return displayQuotedText(describeAttachmentTokens(describeTabReferences(text), new Map(
    Array.from(attachments, ([id, attachment]) => [id, copiedAttachmentLabel(attachment)]),
  ))).replace(/\r\n/g, '\n');
}

export function validateCopiedAttachment(value: unknown, supportsImage: boolean): CopyableAttachment | undefined {
  if (!value || typeof value !== 'object') return;
  const att = value as CopyableAttachment;
  if (att.type === 'element') {
    if (typeof att.selector !== 'string' || !att.selector.trim() || att.selector.length > 16_384) return;
    const path = typeof att.path === 'string' ? att.path.slice(0, 16_384) : '';
    const tagName = typeof att.tagName === 'string' ? att.tagName.slice(0, 128) : '';
    const textContent = typeof att.textContent === 'string' ? att.textContent.slice(0, 200) : undefined;
    const attributes = Object.fromEntries(Object.entries(att.attributes ?? {}).slice(0, 256)
      .filter(([key, value]) => /^[\w:.-]+$/.test(key) && typeof value === 'string')
      .map(([key, value]) => [key, value.slice(0, 4096)]));
    return { type: 'element', selector: att.selector, path, tagName, attributes, textContent };
  }
  if (typeof att.name !== 'string' || !att.name) return;
  if (att.type === 'folder') {
    if (isFolderRelativePath(att.name) && !att.name.includes('/') && typeof att.path === 'string') {
      const officeTextPath = typeof att.officeTextPath === 'string' && isFolderRelativePath(att.officeTextPath) ? att.officeTextPath : undefined;
      const officeEntries = Array.isArray(att.officeEntries) ? att.officeEntries.slice(0, MAX_FOLDER_FILES).flatMap(entry => {
        if (typeof entry?.path !== 'string' || !isFolderRelativePath(entry.path)) return [];
        const textPath = typeof entry.textPath === 'string' && isFolderRelativePath(entry.textPath) ? entry.textPath : undefined;
        return [{ path: entry.path, textPath, error: typeof entry.error === 'string' ? entry.error : undefined }];
      }) : undefined;
      return { type: 'folder', name: att.name, path: att.path, officeTextPath, officeEntries };
    }
    return;
  }
  if (att.type === 'recording') {
    if (typeof att.json !== 'string' || att.json.length > MAX_RECORDING_SIZE ||
      !Number.isSafeInteger(att.eventCount) || att.eventCount < 0 ||
      !Number.isFinite(att.durationMs) || att.durationMs < 0) return;
    const sizeBytes = new Blob([att.json]).size;
    if (sizeBytes > MAX_RECORDING_SIZE) return;
    try {
      if (!Array.isArray(JSON.parse(att.json)?.events)) return;
    } catch { return; }
    return { type: 'recording', name: att.name, json: att.json, sizeBytes,
      eventCount: att.eventCount, durationMs: att.durationMs, truncatedAttachment: att.truncatedAttachment === true,
      networkCount: Number.isSafeInteger(att.networkCount) && att.networkCount! >= 0 ? att.networkCount : undefined,
      filteredCount: Number.isSafeInteger(att.filteredCount) && att.filteredCount! >= 0 ? att.filteredCount : undefined,
      networkState: att.networkState === 'active' || att.networkState === 'aborted' || att.networkState === 'unavailable'
        ? att.networkState : undefined };
  }
  if (typeof att.mimeType !== 'string') return;
  if (att.type === 'image' && supportsImage && typeof att.data === 'string'
    && att.data.length <= Math.ceil(MAX_IMAGE_SIZE / 3) * 4 && /^[A-Za-z0-9+/]+={0,2}$/.test(att.data)) {
    const file = new File([], att.name, { type: att.mimeType });
    if (planFileIntake([file], { remaining: 1, supportsImage }).accepted[0]?.kind === 'image') {
      return { type: 'image', name: att.name, mimeType: att.mimeType, data: att.data, source: 'paste' };
    }
  }
  if (att.type === 'file' && typeof att.content === 'string' && att.content.length <= MAX_TEXT_FILE_SIZE) {
    const file = new File([att.content], att.name, { type: att.mimeType });
    if (planFileIntake([file], { remaining: 1, supportsImage }).accepted[0]?.kind === 'text') {
      return { type: 'file', name: att.name, mimeType: att.mimeType, content: att.content, size: file.size };
    }
  }
}

export function stripAttachmentTokens(text: string): string {
  return text.replace(/⟦cebian-attachment:[a-f0-9-]{36}⟧ ?/g, '');
}
