import { MAX_IMAGE_SIZE, type ImageAttachment } from '@/lib/agent/attachments';

const PNG_PREFIX = 'data:image/png;base64,';

export function editedAttachment(png: string, original?: ImageAttachment): ImageAttachment | undefined {
  if (!png.startsWith(PNG_PREFIX)) return;
  const data = png.slice(PNG_PREFIX.length);
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  if (!data || data.length % 4 || data.length / 4 * 3 - padding > MAX_IMAGE_SIZE) return;
  return { ...original, type: 'image', source: original?.source ?? 'screenshot', data, mimeType: 'image/png' };
}
