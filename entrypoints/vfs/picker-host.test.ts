import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));

const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

type Listener = (msg: any, sender: chrome.runtime.MessageSender) => unknown;

function stubVfsPage() {
  const { window } = parseHTML('<html><head></head><body><main><p id="target" class="lead">Hello</p></main></body></html>');
  for (const key of ['window', 'document', 'Element', 'HTMLElement', 'Event', 'Node', 'CSS']) {
    if (window[key] !== undefined) vi.stubGlobal(key, window[key]);
  }
  if (!window.CSS?.escape) {
    vi.stubGlobal('CSS', { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, (ch) => '\\' + ch) });
  }
  // linkedom 无布局引擎：elementFromPoint 由用例逐个 mock；closed shadow root
  // 对外不可见，测试里改为 open 以便拿到 overlay 派发事件（生产仍是 closed）。
  (document as any).elementFromPoint = () => null;
  const attachShadow = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function (init: ShadowRootInit) {
    return attachShadow.call(this, { ...init, mode: 'open' });
  };
  const listeners = new Set<Listener>();
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  const getURL = (path: string) => 'chrome-extension://test/' + path.replace(/^\//, '');
  vi.stubGlobal('location', { href: getURL('/vfs.html') + '#/workspaces/s/a.html' });
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'test',
      getURL,
      sendMessage,
      onMessage: {
        addListener: (fn: Listener) => listeners.add(fn),
        removeListener: (fn: Listener) => listeners.delete(fn),
      },
    },
  });
  return {
    window,
    sendMessage,
    notify: (msg: unknown, sender: Partial<chrome.runtime.MessageSender> = { id: 'test' }) =>
      [...listeners].map((fn) => fn(msg, sender as chrome.runtime.MessageSender)),
    listenerCount: () => listeners.size,
  };
}

async function importHost() {
  vi.resetModules();
  await import('./picker-host');
}

describe('VFS 页内指针选取宿主', () => {
  beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
  afterEach(() => {
    (window as any).__cebianPickerCleanup?.();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('收到 picker-start 后在本页挂载 overlay，点击元素回发 picker-result', async () => {
    const page = stubVfsPage();
    await importHost();
    expect(page.listenerCount()).toBe(1);

    page.notify({ type: 'cebian:picker-start', iframeEnterHint: 'hint' });
    const host = document.getElementById('cebian-picker-host');
    expect(host).toBeTruthy();
    expect(document.getElementById('cebian-picker-cursor')).toBeTruthy();

    const target = document.getElementById('target')!;
    (target as any).getBoundingClientRect = () => ({ x: 5, y: 6, width: 100, height: 20, left: 5, top: 6, right: 105, bottom: 26 });
    vi.spyOn(document, 'elementFromPoint').mockReturnValue(target);
    const overlay = host!.shadowRoot!.querySelector('.overlay')!;
    overlay.dispatchEvent(Object.assign(new window.Event('pointermove', { bubbles: true }), { clientX: 10, clientY: 10 }));
    overlay.dispatchEvent(Object.assign(new window.Event('click', { bubbles: true, cancelable: true }), { clientX: 10, clientY: 10 }));

    expect(page.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'cebian:picker-result',
      tagName: 'p',
      selector: '#target',
      attributes: expect.objectContaining({ id: 'target', class: 'lead' }),
      rect: { x: 5, y: 6, width: 100, height: 20 },
    }));
    expect(document.getElementById('cebian-picker-host')).toBeNull();
    expect(document.getElementById('cebian-picker-cursor')).toBeNull();
  });

  it('Esc 回发 picker-cancel 并拆除 overlay', async () => {
    const page = stubVfsPage();
    await importHost();
    page.notify({ type: 'cebian:picker-start', iframeEnterHint: 'hint' });
    expect(document.getElementById('cebian-picker-host')).toBeTruthy();

    window.dispatchEvent(Object.assign(new window.Event('keydown', { cancelable: true }), { key: 'Escape' }));
    expect(page.sendMessage).toHaveBeenCalledWith({ type: 'cebian:picker-cancel' });
    expect(document.getElementById('cebian-picker-host')).toBeNull();
  });

  it('picker-stop 静默拆除 overlay，不回发消息', async () => {
    const page = stubVfsPage();
    await importHost();
    page.notify({ type: 'cebian:picker-start', iframeEnterHint: 'hint' });
    page.sendMessage.mockClear();

    page.notify({ type: 'cebian:picker-stop' });
    expect(document.getElementById('cebian-picker-host')).toBeNull();
    expect(document.getElementById('cebian-picker-cursor')).toBeNull();
    expect(page.sendMessage).not.toHaveBeenCalled();
  });

  it('忽略非本扩展来源与无关消息，不影响其他监听器', async () => {
    const page = stubVfsPage();
    await importHost();

    const unrelated = page.notify({ type: 'other-message' });
    expect(unrelated.every((res) => res === undefined)).toBe(true);
    expect(document.getElementById('cebian-picker-host')).toBeNull();

    page.notify({ type: 'cebian:picker-start', iframeEnterHint: 'hint' }, { id: 'other-extension' });
    expect(document.getElementById('cebian-picker-host')).toBeNull();
  });

  it('点击 iframe 区域回发 picker-enter-iframe（由侧边栏决定提示不支持）', async () => {
    const page = stubVfsPage();
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    await importHost();
    page.notify({ type: 'cebian:picker-start', iframeEnterHint: 'hint' });

    vi.spyOn(document, 'elementFromPoint').mockReturnValue(iframe);
    const overlay = document.getElementById('cebian-picker-host')!.shadowRoot!.querySelector('.overlay')!;
    overlay.dispatchEvent(Object.assign(new window.Event('pointermove', { bubbles: true }), { clientX: 1, clientY: 1 }));
    overlay.dispatchEvent(Object.assign(new window.Event('click', { bubbles: true, cancelable: true }), { clientX: 1, clientY: 1 }));

    expect(page.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'cebian:picker-enter-iframe' }));
    expect(document.getElementById('cebian-picker-host')).toBeNull();
  });

  it('注册沙箱桥后：picker-stop 转发 stop，宿主 overlay 一并拆除', async () => {
    const page = stubVfsPage();
    await importHost();
    const { registerPreviewBridge } = await import('./picker-host');
    const bridge = vi.fn(() => true);
    const unregister = registerPreviewBridge(bridge);
    try {
      page.notify({ type: 'cebian:picker-start', iframeEnterHint: 'hint' });
      expect(document.getElementById('cebian-picker-host')).toBeTruthy();
      page.notify({ type: 'cebian:picker-stop' });
      expect(bridge).toHaveBeenCalledWith('stop');
      expect(document.getElementById('cebian-picker-host')).toBeNull();
    } finally {
      unregister();
    }
  });
});
