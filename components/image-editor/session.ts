import { copyPng } from '@/lib/ui/clipboard';
import { startEditor } from './editor.js';
import type { EditableImage, EditorResult } from '@/lib/image-editor/model';

export async function editImage(
  image: EditableImage,
  options: {
    capture?: boolean;
    name: string;
    signal: AbortSignal;
    download?: (png: string, filename: string) => Promise<void>;
    onApply: (result: EditorResult) => string | void | Promise<string | void>;
  },
) {
  const bitmap = new Image();
  bitmap.src = image.source;
  await bitmap.decode();
  options.signal.throwIfAborted();

  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'closed' });
  const previousFocus = document.activeElement;
  // Prevent canvas wheel gestures and browser touch overscroll from moving the page underneath.
  host.style.cssText = 'position:fixed!important;inset:0!important;z-index:2147483647!important;overscroll-behavior:contain!important;touch-action:none!important;';
  // A modal surface also works when the webpage already has its own modal.
  const surface = options.capture ? document.createElement('dialog') : undefined;
  if (surface) {
    surface.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;width:100vw!important;height:100dvh!important;overflow:hidden!important;max-width:none!important;max-height:none!important;margin:0!important;padding:0!important;background:transparent!important;display:block!important;overscroll-behavior:contain!important;';
    document.documentElement.append(surface);
    surface.append(host);
    try { surface.showModal(); } catch (error) { surface.remove(); throw error; }
    surface.addEventListener('cancel', (event) => { event.preventDefault(); controller.abort(); }, { signal });
  } else {
    document.documentElement.append(host);
  }
  const container = surface ?? host;
  return new Promise<void>((resolve, reject) => {
    function close() {
      container.remove();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
      resolve();
    }
    signal.addEventListener('abort', close, { once: true });
    try {
      startEditor(root, {
        image: bitmap,
        capture: options.capture ?? false,
        name: options.name,
        state: image.state,
        signal,
        cancel: () => controller.abort(),
        copyImage: copyPng,
        download: options.download ?? (async (url, filename) => {
          await chrome.downloads.download({ url, filename, conflictAction: 'uniquify' });
        }),
        onApply: async (result) => {
          if (signal.aborted) return;
          const error = await options.onApply(result);
          if (!error) controller.abort();
          return error;
        },
      });
    } catch (error) {
      signal.removeEventListener('abort', close);
      controller.abort();
      container.remove();
      reject(error);
    }
  });
}
