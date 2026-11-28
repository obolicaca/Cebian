import type { EditorResult } from '@/lib/image-editor/model';

export const CAPTURE_PORT = 'cebian-screenshot';
export const EDIT_CAPTURE = 'cebian-edit-screenshot';
type CaptureMode = 'region' | 'viewport' | 'fullPage';
type OpenCaptureEditor = { kind: 'start'; source: string; url?: string; mode: CaptureMode };

export type CaptureUpdate =
  | { kind: 'apply'; original: string; result: EditorResult }
  | { kind: 'error' }
  | { kind: 'closed' }
  | { kind: 'interrupted' };

type CaptureEnd = 'closed' | 'interrupted';

export async function capturePage(
  mode: CaptureMode,
  signal: AbortSignal,
  onApply: (source: string, result: EditorResult) => string | void,
): Promise<CaptureEnd> {
  const windowId = (await chrome.windows.getCurrent()).id;
  if (signal.aborted) return 'closed';
  const port = chrome.runtime.connect({ name: CAPTURE_PORT });
  return new Promise((resolve, reject) => {
    let settled = false;
    let applied = false;
    const interrupted = (): CaptureEnd => applied ? 'closed' : 'interrupted';
    const heartbeat = setInterval(() => send({ kind: 'ping' }), 15_000);

    function finish(outcome: CaptureEnd | Error, disconnect = true) {
      if (settled) return;
      settled = true;
      clearInterval(heartbeat);
      signal.removeEventListener('abort', abort);
      if (disconnect) port.disconnect();
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    }
    function abort() { finish('closed'); }
    function send(message: { kind: 'ping' } | { kind: 'start'; windowId?: number; mode: CaptureMode } | { kind: 'applied'; error?: string | void }) {
      try {
        port.postMessage(message);
      } catch {
        // A posted heartbeat or acknowledgment can race a browser-side port closure.
        finish(interrupted());
      }
    }

    signal.addEventListener('abort', abort, { once: true });
    port.onDisconnect.addListener(() => {
      // Chromium exposes lastError only during this callback.
      void chrome.runtime.lastError;
      finish(interrupted(), false);
    });
    port.onMessage.addListener((update: CaptureUpdate) => {
      if (settled) return;
      switch (update.kind) {
        case 'apply': {
          if (applied) return;
          try {
            const error = onApply(update.original, update.result);
            applied = !error;
            send({ kind: 'applied', error });
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
          }
          break;
        }
        case 'error':
          finish(applied ? 'closed' : new Error('Could not capture the active tab'));
          break;
        case 'interrupted':
          finish(interrupted());
          break;
        case 'closed':
          finish('closed');
          break;
      }
    });
    send({ kind: 'start', windowId, mode });
  });
}

export type { CaptureMode, OpenCaptureEditor };
