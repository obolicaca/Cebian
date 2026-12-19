import { initI18n, t } from '@/lib/i18n';
import { EDIT_CAPTURE } from '@/lib/image-editor/protocol';
import { runCaptureEditorHost } from '@/lib/image-editor/editor-host';
import { editImage } from '@/components/image-editor/session';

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
      runCaptureEditorHost(port, { editImage, languageReady, translate: t, scope: scope.signal });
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
