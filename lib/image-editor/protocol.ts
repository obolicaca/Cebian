import type { EditorResult } from '@/lib/image-editor/model';

export const CAPTURE_PORT = 'cebian-screenshot';
export const EDIT_CAPTURE = 'cebian-edit-screenshot';
const HEARTBEAT_MS = 15_000;
const EDITOR_CLOSE_MS = 5_000;
type CaptureMode = 'region' | 'viewport' | 'fullPage';
type OpenCaptureEditor = { kind: 'start'; source: string; url?: string; mode: CaptureMode };

type CaptureEnd = 'closed' | 'interrupted' | 'unsupported' | 'busy';
export type CaptureUpdate =
  | { kind: 'apply'; original: string; result: EditorResult }
  | { kind: 'error' | 'ready' | 'pong' | CaptureEnd };

function isScreenshotConnectionClosed(error: unknown) {
  return !chrome.runtime?.id ||
    /disconnected port|context invalidated|receiving end does not exist|(?:message port|message channel) closed/i.test(String(error));
}

export function postScreenshotMessage(port: chrome.runtime.Port, message: unknown): 'sent' | 'disconnected' | 'failed' {
  try {
    port.postMessage(message);
    return 'sent';
  } catch (error) {
    // The remote document can close before the browser delivers its disconnect event.
    return isScreenshotConnectionClosed(error) ? 'disconnected' : 'failed';
  }
}

export function disconnectScreenshotPort(port: chrome.runtime.Port) {
  if (!chrome.runtime?.id) return;
  try {
    port.disconnect();
  } catch (error) {
    // 扩展上下文可能在检查后失效，清理端口不应阻止截图流程结束。
    if (!isScreenshotConnectionClosed(error)) console.warn('[Screenshot] Could not disconnect the port', error);
  }
}

export async function capturePage(
  mode: CaptureMode,
  signal: AbortSignal,
  onApply: (source: string, result: EditorResult) => string | void,
): Promise<CaptureEnd> {
  let windowId: number | undefined;
  try {
    windowId = (await chrome.windows.getCurrent()).id;
  } catch {
    // The background can still resolve the window from the sender or active browser window.
  }
  if (signal.aborted) return 'closed';
  if (!chrome.runtime?.id) return 'interrupted';
  let port: chrome.runtime.Port;
  try {
    port = chrome.runtime.connect({ name: CAPTURE_PORT });
  } catch (error) {
    if (isScreenshotConnectionClosed(error)) return 'interrupted';
    throw error;
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let applied = false;
    const interrupted = (): CaptureEnd => applied ? 'closed' : 'interrupted';
    const startup = setTimeout(() => finish(interrupted()), mode === 'fullPage' ? 90_000 : 20_000);
    let closeTimeout: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    let pongTimeout: ReturnType<typeof setTimeout> | undefined;

    function schedulePing() {
      clearTimeout(heartbeat);
      heartbeat = setTimeout(() => {
        pongTimeout = setTimeout(() => finish(interrupted()), HEARTBEAT_MS);
        send({ kind: 'ping' });
      }, HEARTBEAT_MS);
    }

    function finish(outcome: CaptureEnd | Error, disconnect = true) {
      if (settled) return;
      settled = true;
      clearTimeout(heartbeat);
      clearTimeout(pongTimeout);
      clearTimeout(startup);
      clearTimeout(closeTimeout);
      signal.removeEventListener('abort', abort);
      if (disconnect) disconnectScreenshotPort(port);
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    }
    function abort() { finish('closed'); }
    function send(message: { kind: 'ping' } | { kind: 'start'; windowId?: number; mode: CaptureMode } | { kind: 'applied'; error?: string | void }) {
      const delivery = postScreenshotMessage(port, message);
      if (delivery === 'disconnected') finish(interrupted());
      else if (delivery === 'failed') finish(applied ? 'closed' : new Error('Could not send the screenshot request'));
    }

    signal.addEventListener('abort', abort, { once: true });
    port.onDisconnect.addListener(() => {
      // Chromium exposes lastError only during this callback.
      void chrome.runtime?.lastError;
      finish(interrupted(), false);
    });
    port.onMessage.addListener((update: CaptureUpdate) => {
      if (settled) return;
      switch (update.kind) {
        case 'pong':
          clearTimeout(pongTimeout);
          schedulePing();
          break;
        case 'ready':
          clearTimeout(startup);
          break;
        case 'apply': {
          if (applied) return;
          clearTimeout(startup);
          try {
            const error = onApply(update.original, update.result);
            applied = !error;
            if (applied) closeTimeout = setTimeout(() => finish('closed'), EDITOR_CLOSE_MS);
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
        case 'unsupported':
        case 'busy':
          finish(update.kind);
          break;
      }
    });
    schedulePing();
    send({ kind: 'start', windowId, mode });
  });
}

export type { CaptureMode, OpenCaptureEditor };
