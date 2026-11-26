import { MAX_IMAGE_SIZE } from '@/lib/agent/attachments';

const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|svg|avif)(?:$|@)/i;

function imageUrl(value: string): string | undefined {
  if (/^data:image\//i.test(value)) return 'data:' + value.slice(5);
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    // Relative URLs do not identify a source across browser tabs.
  }
}

export function readDroppedImages(transfer: DataTransfer): { urls: string[]; unreadable: boolean } {
  const html = transfer.getData('text/html');
  const template = document.createElement('template');
  if (html) template.innerHTML = html;
  const srcs = [...template.content.querySelectorAll('img[src]')].map((image) => image.getAttribute('src') ?? '');
  const uriList = transfer.getData('text/uri-list').split(/\r?\n/).map((line) => line.trim())
    .filter((line) => !line.startsWith('#'));
  const imageLinks = uriList.filter((value) => {
    if (/^data:image\//i.test(value)) return true;
    try { return IMAGE_PATH.test(new URL(value).pathname); } catch { return false; }
  });
  const urls = srcs.map(imageUrl).filter((url): url is string => Boolean(url));
  const candidates = urls.length ? urls : imageLinks.map(imageUrl).filter((url): url is string => Boolean(url));
  return { urls: [...new Set(candidates)], unreadable: srcs.length > urls.length && (urls.length > 0 || candidates.length === 0) };
}

export class DroppedImageTooLarge extends Error {}

export function droppedImageName(url: string): string {
  if (!url.startsWith('data:')) {
    const segment = new URL(url).pathname.split('/').pop();
    if (segment) return segment.slice(0, 120);
  }
  return 'image';
}

export async function fetchDroppedImage(url: string, signal: AbortSignal): Promise<File> {
  if (url.startsWith('data:') && url.length > MAX_IMAGE_SIZE * 4 + 256) throw new DroppedImageTooLarge();
  const response = await fetch(url, {
    credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
  if (!response.ok || !response.body || !type.startsWith('image/')) {
    await response.body?.cancel();
    throw new Error('The dropped source did not return an image');
  }
  const reader = response.body.getReader();
  const parts: BlobPart[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_IMAGE_SIZE) throw new DroppedImageTooLarge();
      parts.push(value.slice());
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!size) throw new Error('The dropped image was empty');
  return new File(parts, droppedImageName(url), { type });
}

export async function validateDroppedImage(file: File, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const url = URL.createObjectURL(file);
  const image = new Image();
  const cancel = () => { image.src = ''; };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    image.src = url;
    await image.decode();
  } finally {
    signal.removeEventListener('abort', cancel);
    URL.revokeObjectURL(url);
  }
}
