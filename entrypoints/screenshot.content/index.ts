import { initI18n, t } from '@/lib/i18n';
import { EDIT_CAPTURE, disconnectScreenshotPort, postScreenshotMessage, type OpenCaptureEditor } from '@/lib/image-editor/protocol';
import { editImage } from '@/components/image-editor/session';
import type { EditorResult } from '@/lib/image-editor/model';

const scopeKey = '__cebianCloseScreenshotListener';
const target = globalThis as typeof globalThis & { [scopeKey]?: () => void };

export default defineContentScript({
  matches: [],
  registration: 'runtime',
  main(ctx) {
    target[scopeKey]?.();
    const scope = new AbortController();
    const languageReady = initI18n();
    const connect = (port: chrome.runtime.Port) => {
      if (port.name !== EDIT_CAPTURE) return;
      const controller = new AbortController();
      const signal = AbortSignal.any([scope.signal, controller.signal]);
      let reply: ((error?: string) => void) | undefined;
      let started = false;
      let downloadReply: { resolve: (saved: boolean) => void; reject: (reason: Error) => void } | undefined;
      function send(message: unknown) {
        const delivery = postScreenshotMessage(port, message);
        if (delivery === 'sent') return;
        controller.abort();
        if (delivery === 'failed' && postScreenshotMessage(port, { kind: 'error' }) === 'sent') return;
        disconnectScreenshotPort(port);
      }
      signal.addEventListener('abort', () => {
        reply?.();
        downloadReply?.reject(new Error('Screenshot editor closed'));
      }, { once: true });
      function stopEditor() {
        controller.abort();
        disconnectScreenshotPort(port);
      }
      scope.signal.addEventListener('abort', stopEditor, { once: true });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        scope.signal.removeEventListener('abort', stopEditor);
        controller.abort();
      });
      port.onMessage.addListener((message: OpenCaptureEditor | { kind: 'applied'; error?: string } | { kind: 'downloaded'; ok: boolean; cancelled?: boolean }) => {
        if (message.kind === 'applied') {
          reply?.(message.error);
          reply = undefined;
        }
        if (message.kind === 'downloaded') {
          if (message.ok || message.cancelled) downloadReply?.resolve(message.ok);
          else downloadReply?.reject(new Error('Could not download the PNG'));
          downloadReply = undefined;
        }
        if (started || message.kind !== 'start' || typeof message.source !== 'string') return;
        started = true;
        if (message.url !== location.href) {
          send({ kind: 'interrupted' });
          return;
        }
        void languageReady.then(() => editImage({ source: message.source }, {
          capture: message.mode === 'region',
          applyLabel: t('chat.imageEditor.applyToComposer'),
          name: t('chat.attachments.screenshot'),
          signal,
          onReady: () => send({ kind: 'ready' }),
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
        });
      });
    };
    chrome.runtime.onConnect.addListener(connect);
    const stop = () => {
      scope.abort();
      if (chrome.runtime?.id) chrome.runtime.onConnect.removeListener(connect);
      if (target[scopeKey] === stop) delete target[scopeKey];
    };
    target[scopeKey] = stop;
    ctx.onInvalidated(stop);
  },
});
