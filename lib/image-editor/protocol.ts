import { base64ToBytes } from '@/lib/utils';
import type { EditorResult } from '@/lib/image-editor/model';

export const CAPTURE_PORT = 'cebian-screenshot';
export const EDIT_CAPTURE = 'cebian-edit-screenshot';
// background → VFS 页内宿主的单向启动通知（扩展页无法注入 content script，改由页内常驻宿主反向连接 EDIT_CAPTURE）。
export const OPEN_VFS_CAPTURE_EDITOR = 'openCaptureEditor';
const HEARTBEAT_MS = 15_000;
const EDITOR_CLOSE_MS = 5_000;
type CaptureMode = 'region' | 'viewport' | 'fullPage';
type OpenCaptureEditor = { kind: 'start'; source: string; url?: string; mode: CaptureMode; canSaveToLibrary?: boolean };
type OpenVfsCaptureEditor = { kind: typeof OPEN_VFS_CAPTURE_EDITOR };

type CaptureEnd = 'closed' | 'interrupted' | 'busy';
/** 不可用原因的 i18n key（与 capture-target / 通用兜底文案保持一致的封闭集合）。 */
type CaptureUnsupportedReason = 'chat.composer.screenshotUnsupported' | 'chat.composer.screenshotFullPageVfsUnavailable';
// unsupported 可携带可展示原因的 i18n key（如 VFS 目标拒绝整页截图）；其余结束态保持字符串。
type CaptureOutcome = CaptureEnd | { kind: 'unsupported'; reason: CaptureUnsupportedReason };
type LibraryDismissed = { kind: 'libraryDismissed'; ok: boolean };
type CaptureRequest =
  | LibraryDismissed
  | { kind: 'ping' }
  | { kind: 'start'; windowId?: number; mode: CaptureMode; canSaveToLibrary?: boolean }
  | { kind: 'applied'; error?: string | void };
export type CaptureUpdate =
  | { kind: 'cancelLibrarySave' }
  | { kind: 'saveToLibrary'; png: string; switchedFromComposer?: boolean }
  | { kind: 'apply'; original: string; result: EditorResult }
  | { kind: 'unsupported'; reason?: string }
  | { kind: 'error' | 'ready' | 'pong' | Exclude<CaptureEnd, 'unsupported'> };

// Chromium 的扩展消息上限为 64 MiB，需计入 JSON 外壳和 Base64 膨胀。
const PNG_PREFIX = 'data:image/png;base64,';
const MAX_BASE64_LENGTH = 64 * 1024 * 1024 - JSON.stringify({ kind: 'saveToLibrary', png: PNG_PREFIX, switchedFromComposer: true }).length;

function isScreenshotPng(png: unknown): png is string {
  return typeof png === 'string' && png.length <= PNG_PREFIX.length + MAX_BASE64_LENGTH
    && png.startsWith(PNG_PREFIX + 'iVBORw0KGgo');
}

async function encodeScreenshotPng(png: Blob, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!(png instanceof Blob) || png.type !== 'image/png' || !png.size || Math.ceil(png.size / 3) * 4 > MAX_BASE64_LENGTH) {
    throw Error('Invalid screenshot PNG');
  }
  const reader = new FileReader();
  const abort = () => reader.abort();
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await new Promise<string>((resolve, reject) => {
      reader.onload = () => isScreenshotPng(reader.result) ? resolve(reader.result) : reject(Error('Invalid screenshot PNG'));
      reader.onerror = () => reject(reader.error);
      reader.onabort = () => reject(signal.reason);
      reader.readAsDataURL(png);
    });
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function watchSaveEscape(signal: AbortSignal, cancel: () => void) {
  function onKey(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    cancel();
  }
  window.addEventListener('keydown', onKey, { capture: true, signal });
  return () => window.removeEventListener('keydown', onKey, { capture: true });
}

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
  saveToLibrary?: (png: Blob, dismiss: AbortSignal, switchedFromComposer?: boolean) => Promise<void>,
): Promise<CaptureOutcome> {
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
    let libraryDismissal: AbortController | undefined;
    const interrupted = (): CaptureOutcome => applied ? 'closed' : 'interrupted';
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

    function finish(outcome: CaptureOutcome | Error, disconnect = true) {
      if (settled) return;
      settled = true;
      libraryDismissal?.abort();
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
    function send(message: CaptureRequest) {
      const delivery = postScreenshotMessage(port, message);
      if (delivery === 'disconnected') finish(interrupted());
      else if (delivery === 'failed') finish(applied ? 'closed' : new Error('Could not send the screenshot request'));
    }

    async function saveSnapshot({ png, switchedFromComposer }: Extract<CaptureUpdate, { kind: 'saveToLibrary' }>) {
      if (libraryDismissal || applied) return;
      const request = new AbortController();
      libraryDismissal = request;
      const dismiss = request.signal;
      let ok = false;
      try {
        if (!saveToLibrary || !isScreenshotPng(png)) return;
        const data = png.slice(PNG_PREFIX.length);
        const blob = new Blob([new Uint8Array(base64ToBytes(data))], { type: 'image/png' });
        // 独立聊天标签页此时已有焦点，弹窗挂载前也要响应取消。
        const stop = watchSaveEscape(dismiss, () => request.abort());
        try {
          const bitmap = await createImageBitmap(blob);
          bitmap.close();
        } finally {
          stop();
        }
        if (dismiss.aborted || applied) return;
        if (switchedFromComposer === true) await saveToLibrary(blob, dismiss, true);
        else await saveToLibrary(blob, dismiss);
        ok = true;
      } catch {
        // 保存失败由编辑器提示，截图仍可继续编辑。
      } finally {
        libraryDismissal = undefined;
        if (!settled) send({ kind: 'libraryDismissed', ok: ok || dismiss.aborted });
      }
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
        case 'cancelLibrarySave':
          libraryDismissal?.abort();
          break;
        case 'saveToLibrary':
          void saveSnapshot(update);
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
        case 'busy':
          finish(update.kind);
          break;
        case 'unsupported':
          finish({
            kind: 'unsupported',
            reason: update.reason === 'chat.composer.screenshotFullPageVfsUnavailable'
              ? update.reason : 'chat.composer.screenshotUnsupported',
          });
          break;
      }
    });
    schedulePing();
    send({ kind: 'start', windowId, mode, ...(saveToLibrary && { canSaveToLibrary: true }) });
  });
}

export { encodeScreenshotPng, isScreenshotPng, watchSaveEscape };
export type { CaptureMode, CaptureOutcome, LibraryDismissed, OpenCaptureEditor, OpenVfsCaptureEditor };
