// 虚拟 Shell 内置文档提取边界的默认生产实现（`office2txt` / `pdf2txt` 共用）。
//
// 跨端策略（零重型解析器入驻 background.js，保证 Chrome / Firefox 包体增量与 CSP 合规）：
// - Chrome / Edge MV3（存在 `chrome.offscreen`）：经 `ensureOffscreen()` + `chrome.runtime.sendMessage`
//   路由至 Offscreen 文档执行，并将 `AbortSignal` 实时竞速与转发 `shell-extract-cancel`；
// - Firefox MV2（无 `chrome.offscreen`，后台页具备 DOM）：在后台页内懒挂载单个隐藏同源
//   `<iframe src="offscreen.html">`，通过每请求独立 `MessageChannel` 委托 `entrypoints/offscreen/main.ts`
//   执行真实 Worker 解析，避免在 WXT background 单文件构建中内联 WASM/PDF Worker。
//
// 注意：本模块仅供后台/Shell 执行层使用，不得被 UI / components / hooks 导入。

import { ensureOffscreen, resetOffscreenIfMissing } from '@/lib/tools/offscreen';
import type { ShellDocumentExtractor, ShellExtractKind, ShellPdfExtractOptions } from './types';

interface CreateDefaultShellDocumentExtractorOptions {
  /** 单次提取最大字符数，默认 2,000,000（钳制在 `MAX_SHELL_EXTRACT_CHARS` 内）。 */
  maxChars?: number;
}

interface ShellExtractWireResponse {
  result?: string;
  error?: string;
}

const DEFAULT_MAX_SHELL_EXTRACT_CHARS = 2_000_000;
const MAX_SHELL_EXTRACT_CHARS = 4_000_000;
const HIDDEN_FRAME_READY_TIMEOUT_MS = 10_000;
const HIDDEN_FRAME_READY_MSG = 'shell-extract-host-ready';

function clampMaxChars(maxChars: number | undefined): number {
  if (maxChars === undefined) return DEFAULT_MAX_SHELL_EXTRACT_CHARS;
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars) || maxChars < 1) {
    throw new Error('Invalid maxChars for shell document extraction.');
  }
  return Math.min(Math.floor(maxChars), MAX_SHELL_EXTRACT_CHARS);
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  if (reason instanceof Error && reason.message) {
    const err = new Error(reason.message);
    err.name = 'AbortError';
    return err;
  }
  const err = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Shell document extraction aborted.');
  err.name = 'AbortError';
  return err;
}

function supportsChromeOffscreen(): boolean {
  return typeof chrome !== 'undefined' && typeof chrome.offscreen?.hasDocument === 'function';
}

function supportsHiddenOffscreenFrame(): boolean {
  return (
    typeof window !== 'undefined'
    && typeof document !== 'undefined'
    && typeof document.createElement === 'function'
    && typeof MessageChannel !== 'undefined'
    && typeof chrome !== 'undefined'
    && typeof chrome.runtime?.getURL === 'function'
    && typeof window.location?.origin === 'string'
    && window.location.origin !== 'null'
    && window.location.origin.length > 0
  );
}

async function sendOffscreenExtractOnce(
  kind: ShellExtractKind,
  absPath: string,
  maxChars: number,
  options: { pageRange?: string; signal?: AbortSignal },
): Promise<ShellExtractWireResponse | undefined> {
  const { pageRange, signal } = options;
  const id = crypto.randomUUID();
  const sendPromise = chrome.runtime.sendMessage({
    type: 'shell-extract-document',
    id,
    kind,
    path: absPath,
    ...(pageRange !== undefined ? { pageRange } : {}),
    maxChars,
  }) as Promise<ShellExtractWireResponse | undefined>;
  // 防止 abort 立即拒绝后，延迟失败的 sendMessage 触发未捕获的 Promise rejection。
  void sendPromise.catch(() => {});

  let onAbort: (() => void) | undefined;
  return (signal
    ? new Promise<ShellExtractWireResponse | undefined>((resolve, reject) => {
        onAbort = () => {
          void chrome.runtime.sendMessage({ type: 'shell-extract-cancel', id }).catch(() => {});
          reject(toAbortError(signal.reason));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        sendPromise.then(resolve, reject);
      })
    : sendPromise
  ).finally(() => {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  });
}

async function extractViaOffscreen(
  kind: ShellExtractKind,
  absPath: string,
  maxChars: number,
  options: { pageRange?: string; signal?: AbortSignal } = {},
): Promise<string> {
  const { signal } = options;
  if (signal?.aborted) throw toAbortError(signal.reason);
  await awaitWithAbort(ensureOffscreen(), signal);
  if (signal?.aborted) throw toAbortError(signal.reason);

  for (let attempt = 0; attempt < 2; attempt++) {
    let response: ShellExtractWireResponse | undefined;
    let sendError: unknown;
    let failed = false;

    try {
      response = await sendOffscreenExtractOnce(kind, absPath, maxChars, options);
    } catch (error) {
      if (signal?.aborted) {
        throw toAbortError(signal.reason);
      }
      failed = true;
      sendError = error;
    }

    if (signal?.aborted) {
      throw toAbortError(signal.reason);
    }

    if (failed || response === undefined) {
      let missing = false;
      if (attempt === 0) {
        try {
          missing = !(await awaitWithAbort(chrome.offscreen.hasDocument(), signal));
        } catch (error) {
          if (signal?.aborted) throw toAbortError(signal.reason);
          missing = false;
        }
      }
      await awaitWithAbort(resetOffscreenIfMissing().catch(() => {}), signal);
      if (signal?.aborted) {
        throw toAbortError(signal.reason);
      }
      if (attempt === 0 && missing) {
        await awaitWithAbort(ensureOffscreen(), signal);
        if (signal?.aborted) {
          throw toAbortError(signal.reason);
        }
        continue;
      }
      if (failed) {
        throw sendError instanceof Error ? sendError : new Error(String(sendError));
      }
      throw new Error('Document parser unavailable.');
    }

    if (response.result === undefined) {
      throw new Error(response.error ?? 'Document parser unavailable.');
    }
    return response.result;
  }

  throw new Error('Document parser unavailable.');
}

// ─── Firefox MV2 后台页隐藏同源 Offscreen Iframe 宿主 ───

interface HiddenFrameHost {
  iframe: HTMLIFrameElement;
  window: Window;
}

interface HiddenFrameHostEntry {
  promise: Promise<HiddenFrameHost>;
  cancel: () => void;
}

let hiddenFrameHostEntry: HiddenFrameHostEntry | null = null;

function detachHiddenFrame(iframe: HTMLIFrameElement): void {
  try {
    iframe.remove();
  } catch {
    // 忽略卸载过程中的 DOM 异常
  }
}

function resetHiddenFrameHostEntry(expected?: HiddenFrameHostEntry): void {
  const existing = hiddenFrameHostEntry;
  if (!existing) return;
  if (expected && existing !== expected) return;
  hiddenFrameHostEntry = null;
  // 若宿主 iframe 仍在加载中，立即同步取消（清定时器、移除 message 监听、卸载 iframe 并拒绝等待者）；
  // 若已加载完成，则同步卸载 iframe。
  existing.cancel();
  void existing.promise.then((host) => detachHiddenFrame(host.iframe)).catch(() => {});
}

function resetHiddenFrameHost(): void {
  resetHiddenFrameHostEntry();
}

async function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  void promise.catch(() => {});
  if (signal.aborted) throw toAbortError(signal.reason);
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(toAbortError(signal.reason));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(resolve, reject);
    });
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function ensureHiddenOffscreenFrame(
  signal?: AbortSignal,
): Promise<{ entry: HiddenFrameHostEntry; window: Window }> {
  if (signal?.aborted) throw toAbortError(signal.reason);

  while (hiddenFrameHostEntry) {
    const pending = hiddenFrameHostEntry;
    const existing = await awaitWithAbort(pending.promise, signal);
    if (hiddenFrameHostEntry === pending && existing.iframe.isConnected && existing.iframe.contentWindow) {
      return { entry: pending, window: existing.iframe.contentWindow };
    }
    resetHiddenFrameHostEntry(pending);
  }

  const origin = window.location.origin;
  let cancelLoad = () => {};
  let settled = false;
  let failedSync = false;
  let createdEntry: HiddenFrameHostEntry | null = null;

  const created = new Promise<HiddenFrameHost>((resolve, reject) => {
    let iframe: HTMLIFrameElement | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let messageListenerAttached = false;
    let errorListenerAttached = false;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (messageListenerAttached) {
        window.removeEventListener('message', onMessage);
        messageListenerAttached = false;
      }
      if (errorListenerAttached && iframe) {
        iframe.removeEventListener('error', onError);
        errorListenerAttached = false;
      }
    };

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      failedSync = true;
      cleanup();
      if (iframe) detachHiddenFrame(iframe);
      if (createdEntry && hiddenFrameHostEntry === createdEntry) {
        hiddenFrameHostEntry = null;
      }
      reject(new Error(message));
    };

    cancelLoad = () => {
      if (!settled) {
        fail('Offscreen document parser frame was reset.');
      } else if (iframe) {
        detachHiddenFrame(iframe);
      }
    };

    const onMessage = (event: MessageEvent) => {
      if (settled || !iframe) return;
      if (
        event.origin === origin
        && event.source === iframe.contentWindow
        && typeof event.data === 'object'
        && event.data !== null
        && (event.data as { type?: unknown }).type === HIDDEN_FRAME_READY_MSG
      ) {
        const frameWindow = iframe.contentWindow;
        if (!frameWindow) {
          fail('Offscreen parser frame is unavailable.');
          return;
        }
        settled = true;
        cleanup();
        resolve({ iframe, window: frameWindow });
      }
    };

    const onError = () => fail('Failed to load offscreen document parser frame.');

    try {
      const frameUrl = chrome.runtime.getURL('offscreen.html');
      const mountParent = document.body ?? document.documentElement;
      if (!mountParent) {
        fail('Background page DOM is unavailable for document parser frame.');
        return;
      }
      iframe = document.createElement('iframe');
      iframe.style.display = 'none';
      timer = setTimeout(
        () => fail('Timed out waiting for offscreen document parser frame.'),
        HIDDEN_FRAME_READY_TIMEOUT_MS,
      );
      window.addEventListener('message', onMessage);
      messageListenerAttached = true;
      iframe.addEventListener('error', onError, { once: true });
      errorListenerAttached = true;
      iframe.src = frameUrl;
      mountParent.appendChild(iframe);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  });

  createdEntry = { promise: created, cancel: cancelLoad };
  if (!failedSync) {
    hiddenFrameHostEntry = createdEntry;
  }
  void created.catch(() => {});

  const host = await awaitWithAbort(created, signal);
  if (hiddenFrameHostEntry !== createdEntry || !host.iframe.isConnected || !host.iframe.contentWindow) {
    if (hiddenFrameHostEntry === createdEntry) {
      resetHiddenFrameHostEntry(createdEntry);
    }
    throw new Error('Offscreen document parser frame was reset.');
  }
  return { entry: createdEntry, window: host.iframe.contentWindow };
}

async function extractViaHiddenFrame(
  kind: ShellExtractKind,
  absPath: string,
  maxChars: number,
  options: { pageRange?: string; signal?: AbortSignal } = {},
): Promise<string> {
  const { pageRange, signal } = options;
  if (signal?.aborted) throw toAbortError(signal.reason);
  const { entry: hostEntry, window: frameWindow } = await ensureHiddenOffscreenFrame(signal);
  if (signal?.aborted) throw toAbortError(signal.reason);

  const origin = window.location.origin;
  const id = crypto.randomUUID();
  const channel = new MessageChannel();

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let port2Transferred = false;

    const cleanup = () => {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      channel.port1.onmessage = null;
      channel.port1.onmessageerror = null;
      try {
        channel.port1.close();
      } catch {
        // 忽略重复关闭
      }
      if (!port2Transferred) {
        try {
          channel.port2.close();
        } catch {
          // 忽略重复关闭
        }
      }
    };

    const onAbort = signal
      ? () => {
          if (settled) return;
          settled = true;
          if (port2Transferred) {
            try {
              frameWindow.postMessage({ type: 'shell-extract-cancel', id }, origin);
            } catch {
              // 忽略 frame 已销毁时的投递错误
            }
          }
          cleanup();
          reject(toAbortError(signal.reason));
        }
      : undefined;

    if (signal && onAbort) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    channel.port1.onmessage = (event: MessageEvent<ShellExtractWireResponse | undefined>) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) {
        reject(toAbortError(signal.reason));
        return;
      }
      const response = event.data;
      if (response?.result === undefined) {
        reject(new Error(response?.error ?? 'Document parser unavailable.'));
        return;
      }
      resolve(response.result);
    };

    channel.port1.onmessageerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Document parser returned an unreadable response.'));
    };

    try {
      frameWindow.postMessage(
        {
          type: 'shell-extract-document',
          id,
          kind,
          path: absPath,
          ...(pageRange !== undefined ? { pageRange } : {}),
          maxChars,
        },
        origin,
        [channel.port2],
      );
      port2Transferred = true;
    } catch (error) {
      if (settled) return;
      settled = true;
      cleanup();
      resetHiddenFrameHostEntry(hostEntry);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** 创建默认生产环境的虚拟 Shell 文档提取器（Chrome MV3 走 Offscreen，Firefox MV2 走隐藏同源 Offscreen Frame）。 */
function createDefaultShellDocumentExtractor(
  options: CreateDefaultShellDocumentExtractorOptions = {},
): ShellDocumentExtractor {
  const maxChars = clampMaxChars(options.maxChars);

  const extract = async (
    kind: ShellExtractKind,
    absPath: string,
    opts: { pageRange?: string; signal?: AbortSignal } = {},
  ): Promise<string> => {
    if (supportsChromeOffscreen()) {
      return extractViaOffscreen(kind, absPath, maxChars, opts);
    }
    if (supportsHiddenOffscreenFrame()) {
      return extractViaHiddenFrame(kind, absPath, maxChars, opts);
    }
    throw new Error('Document parser is unavailable in this environment.');
  };

  return {
    extractOfficeText(absPath: string, signal?: AbortSignal): Promise<string> {
      return extract('office', absPath, { signal });
    },
    extractPdfText(absPath: string, pdfOptions?: ShellPdfExtractOptions): Promise<string> {
      return extract('pdf', absPath, {
        pageRange: pdfOptions?.pageRange,
        signal: pdfOptions?.signal,
      });
    },
  };
}

export {
  createDefaultShellDocumentExtractor,
  resetHiddenFrameHost,
};
