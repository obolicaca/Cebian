import { getDisplayLanguage } from '@/lib/i18n';
import { chatAppearanceStyle, watchChatAppearance } from '@/lib/ui/chat-appearance';
import { applyDocumentTheme, watchDocumentTheme } from '@/lib/ui/theme';
import { copyPng } from '@/lib/ui/clipboard';
import { startEditor } from './editor.js';
import type { EditableImage, EditorResult } from '@/lib/image-editor/model';

export async function editImage(
  image: EditableImage,
  options: {
    capture?: boolean;
    mount?: HTMLElement;
    applyLabel?: string;
    name: string;
    signal: AbortSignal;
    download: (png: string, filename: string) => Promise<boolean>;
    saveToLibrary?: (png: Blob) => Promise<void>;
    onReady?: () => void;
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
  host.lang = getDisplayLanguage();
  const root = host.attachShadow({ mode: 'closed' });
  const previousFocus = document.activeElement;
  // Prevent canvas wheel gestures and browser touch overscroll from moving the page underneath.
  host.style.cssText = 'position:fixed!important;inset:0!important;z-index:2147483647!important;overscroll-behavior:contain!important;touch-action:none!important;';
  // Resolve preset fallbacks on the same element that receives the appearance properties.
  host.style.setProperty('--font-sans', 'var(--cebian-sans)');
  host.style.setProperty('--font-mono', 'var(--cebian-mono)');
  // A modal surface also works when the webpage already has its own modal.
  const surface = options.capture ? document.createElement('dialog') : undefined;
  if (surface) {
    surface.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;width:100vw!important;height:100dvh!important;overflow:hidden!important;max-width:none!important;max-height:none!important;margin:0!important;padding:0!important;background:transparent!important;display:block!important;overscroll-behavior:contain!important;';
    document.documentElement.append(surface);
    surface.append(host);
    try { surface.showModal(); } catch (error) { surface.remove(); throw error; }
    surface.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (!root.querySelector('#sampleStage')?.hasAttribute('inert')) controller.abort();
    }, { signal });
  } else {
    (options.mount ?? document.documentElement).append(host);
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
      const unwatch = watchChatAppearance((appearance) => {
        for (const [name, value] of Object.entries(chatAppearanceStyle(appearance))) {
          host.style.setProperty(name, String(value));
        }
      });
      signal.addEventListener('abort', unwatch, { once: true });
      if (options.mount) {
        const docTheme = document.documentElement.getAttribute('data-theme');
        const docPreset = document.documentElement.getAttribute('data-theme-preset');
        if (docTheme === 'dark' || docTheme === 'light') {
          host.setAttribute('data-theme', docTheme);
        }
        if (docPreset) {
          host.setAttribute('data-theme-preset', docPreset);
        }
      }
      const unwatchTheme = watchDocumentTheme(({ resolved, preset }) => {
        applyDocumentTheme(resolved, preset, host);
      });
      signal.addEventListener('abort', unwatchTheme, { once: true });
      startEditor(root, {
        image: bitmap,
        inSidepanel: !!options.mount,
        capture: options.capture ?? false,
        applyLabel: options.applyLabel,
        name: options.name,
        state: image.state,
        signal,
        cancel: () => controller.abort(),
        copyImage: copyPng,
        download: options.download,
        saveToLibrary: options.saveToLibrary,
        onApply: async (result) => {
          if (signal.aborted) return;
          const error = await options.onApply(result);
          if (!error) controller.abort();
          return error;
        },
      });
      options.onReady?.();
    } catch (error) {
      signal.removeEventListener('abort', close);
      controller.abort();
      container.remove();
      reject(error);
    }
  });
}
