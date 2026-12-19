// 截图标注编辑器的页内宿主会话：网页内容脚本与 VFS 页共用同一套协议状态机。
// 反向连接 EDIT_CAPTURE 端口，收到 start 后打开标注编辑器；保存 / 下载 / 应用的
// 请求-应答与超时中止都在这里，宿主只提供端口与语言就绪 promise。
// 不得 import lib/browser（内容脚本侧禁入）；编辑器实现经参数注入（lib 不反向依赖 components）。

import {
  EDIT_CAPTURE,
  disconnectScreenshotPort,
  encodeScreenshotPng,
  postScreenshotMessage,
  watchSaveEscape,
  type LibraryDismissed,
  type OpenCaptureEditor,
} from './protocol';
import type { EditorResult } from './model';

/** 与 components/image-editor/session.ts editImage 的参数契约同形（type-only 借用）。 */
type EditImageOptions = {
  capture?: boolean;
  applyLabel?: string;
  name: string;
  signal: AbortSignal;
  download: (png: string, filename: string) => Promise<boolean>;
  saveToLibrary?: (png: Blob) => Promise<void>;
  onReady?: () => void;
  onApply: (result: EditorResult) => string | void | Promise<string | void>;
};

interface EditorHostOptions {
  /** 打开标注编辑器的实现（components 层注入，避免 lib 反向依赖）。 */
  editImage: (image: { source: string }, options: EditImageOptions) => Promise<void>;
  /** 界面语言字典就绪（产出文案前等待）。 */
  languageReady: Promise<unknown>;
  /** 文案翻译（initI18n 之后调用）。 */
  translate: (key: 'chat.imageEditor.applyToComposer' | 'chat.attachments.screenshot') => string;
  /** 外层生命周期信号（内容脚本 invalidate / 重复注入时中止）。 */
  scope?: AbortSignal;
  /** 自持端口（VFS 页反向连接）：start.url 不符与会话结束时主动断开；网页宿主端口由 background 持有。 */
  ownPort?: boolean;
}

/** 在给定端口上运行一次编辑器宿主会话。端口断开 / scope 中止时收敛。 */
function runCaptureEditorHost(port: chrome.runtime.Port, options: EditorHostOptions): () => void {
  const controller = new AbortController();
  const signal = options.scope ? AbortSignal.any([options.scope, controller.signal]) : controller.signal;
  let reply: ((error?: string) => void) | undefined;
  let started = false;
  let libraryReply: { resolve: () => void; reject: (reason: Error) => void } | undefined;
  let downloadReply: { resolve: (saved: boolean) => void; reject: (reason: Error) => void } | undefined;

  function send(message: unknown) {
    const delivery = postScreenshotMessage(port, message);
    if (delivery === 'sent') return;
    controller.abort();
    if (delivery === 'failed' && postScreenshotMessage(port, { kind: 'error' }) === 'sent') return;
    disconnectScreenshotPort(port);
  }

  async function saveToLibrary(png: Blob) {
    signal.throwIfAborted();
    if (libraryReply) throw Error('Screenshot save already pending');
    const pending = Promise.withResolvers<void>();
    libraryReply = pending;
    const encoding = new AbortController();
    let sent = false;
    const stop = watchSaveEscape(signal, () => {
      if (sent) send({ kind: 'cancelLibrarySave' });
      else {
        pending.resolve();
        encoding.abort();
      }
    });
    void encodeScreenshotPng(png, AbortSignal.any([signal, encoding.signal])).then(data => {
      if (signal.aborted || encoding.signal.aborted) return;
      sent = true;
      const delivery = postScreenshotMessage(port, { kind: 'saveToLibrary', png: data });
      if (delivery === 'disconnected') controller.abort();
      else if (delivery === 'failed') pending.reject(Error('Could not send screenshot'));
    }).catch(pending.reject);
    try {
      await pending.promise;
    } finally {
      stop();
      libraryReply = undefined;
    }
  }

  signal.addEventListener('abort', () => {
    reply?.();
    libraryReply?.reject(Error('Screenshot editor closed'));
    downloadReply?.reject(Error('Screenshot editor closed'));
  }, { once: true });

  function stopEditor() {
    controller.abort();
    disconnectScreenshotPort(port);
  }
  options.scope?.addEventListener('abort', stopEditor, { once: true });

  port.onDisconnect.addListener(() => {
    // Chromium 只在此回调期间暴露 lastError。
    void chrome.runtime.lastError;
    options.scope?.removeEventListener('abort', stopEditor);
    controller.abort();
  });

  port.onMessage.addListener((message: OpenCaptureEditor | LibraryDismissed | { kind: 'applied'; error?: string } | { kind: 'downloaded'; ok: boolean; cancelled?: boolean }) => {
    if (message.kind === 'libraryDismissed') {
      if (message.ok === true) libraryReply?.resolve();
      else libraryReply?.reject(Error('Could not save screenshot'));
      return;
    }
    if (message.kind === 'applied') {
      reply?.(message.error);
      reply = undefined;
      return;
    }
    if (message.kind === 'downloaded') {
      if (message.ok || message.cancelled) downloadReply?.resolve(message.ok);
      else downloadReply?.reject(Error('Could not download the PNG'));
      downloadReply = undefined;
      return;
    }
    if (started || message.kind !== 'start' || typeof message.source !== 'string') return;
    started = true;
    if (message.url !== location.href) {
      send({ kind: 'interrupted' });
      if (options.ownPort) {
        controller.abort();
        disconnectScreenshotPort(port);
      }
      return;
    }
    void options.languageReady.then(() => options.editImage({ source: message.source }, {
      capture: message.mode === 'region',
      applyLabel: options.translate('chat.imageEditor.applyToComposer'),
      name: options.translate('chat.attachments.screenshot'),
      signal,
      onReady: () => send({ kind: 'ready' }),
      saveToLibrary: message.canSaveToLibrary ? saveToLibrary : undefined,
      download: (png, filename) => new Promise((resolve, reject) => {
        downloadReply = { resolve, reject };
        send({ kind: 'download', png, filename });
      }),
      onApply: (result: EditorResult) => new Promise((resolve) => {
        const timeout = setTimeout(() => {
          send({ kind: 'interrupted' });
          controller.abort();
        }, 20_000);
        reply = (error) => {
          clearTimeout(timeout);
          resolve(error);
        };
        send({ kind: 'apply', result });
      }),
    })).then(() => {
      if (!signal.aborted) send({ kind: 'closed' });
    }).catch(() => {
      if (!signal.aborted) send({ kind: 'error' });
    }).finally(() => {
      if (options.ownPort) disconnectScreenshotPort(port);
    });
  });

  return () => controller.abort();
}

/** 主动连接 EDIT_CAPTURE 并运行宿主会话（VFS 页：收到启动通知后反向连接）。 */
function connectCaptureEditorHost(options: EditorHostOptions): void {
  let port: chrome.runtime.Port;
  try {
    port = chrome.runtime.connect({ name: EDIT_CAPTURE });
  } catch {
    return;
  }
  runCaptureEditorHost(port, { ...options, ownPort: true });
}

export { runCaptureEditorHost, connectCaptureEditorHost };
export type { EditorHostOptions };
