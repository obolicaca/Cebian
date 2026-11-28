import type { EditorResult } from '@/lib/image-editor/model';

export const CAPTURE_PORT = 'cebian-screenshot';
export const EDIT_CAPTURE = 'cebian-edit-screenshot';

export type CaptureUpdate =
  | { kind: 'apply'; original: string; result: EditorResult }
  | { kind: 'error' }
  | { kind: 'closed' };

export async function capturePage(
  signal: AbortSignal,
  onApply: (source: string, result: EditorResult) => string | void,
): Promise<void> {
  const windowId = (await chrome.windows.getCurrent()).id;
  signal.throwIfAborted();
  const port = chrome.runtime.connect({ name: CAPTURE_PORT });
  return new Promise((resolve, reject) => {
    const heartbeat = setInterval(() => port.postMessage({ kind: 'ping' }), 15_000);
    function cleanup() {
      clearInterval(heartbeat);
      signal.removeEventListener('abort', abort);
    }
    function abort() {
      cleanup();
      port.disconnect();
      resolve();
    }
    signal.addEventListener('abort', abort, { once: true });
    port.onDisconnect.addListener(() => {
      cleanup();
      reject(new Error(chrome.runtime.lastError?.message ?? 'Screenshot connection closed'));
    });
    port.onMessage.addListener((update: CaptureUpdate) => {
      if (signal.aborted) return;
      if (update.kind === 'apply') {
        const error = onApply(update.original, update.result);
        port.postMessage({ kind: 'applied', error });
        return;
      }
      cleanup();
      port.disconnect();
      if (update.kind === 'error') reject(new Error('Could not capture the active tab'));
      else resolve();
    });
    port.postMessage({ kind: 'start', windowId });
  });
}
