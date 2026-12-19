import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EDIT_CAPTURE } from '@/lib/image-editor/protocol';

const editImageMock = vi.fn();
vi.mock('@/components/image-editor/session', () => ({ editImage: (...args: unknown[]) => editImageMock(...args) }));
vi.mock('@/lib/i18n', () => ({ initI18n: async () => {}, t: (key: string) => key }));

function portDouble() {
  const messages = new Set<(message: any) => void>();
  const disconnects = new Set<() => void>();
  return {
    postMessage: vi.fn(),
    disconnect: vi.fn(() => disconnects.forEach(listener => listener())),
    onMessage: {
      addListener: (listener: (message: any) => void) => messages.add(listener),
      removeListener: (listener: (message: any) => void) => messages.delete(listener),
    },
    onDisconnect: {
      addListener: (listener: () => void) => disconnects.add(listener),
      removeListener: (listener: () => void) => disconnects.delete(listener),
    },
    deliver: (message: unknown) => messages.forEach(listener => listener(message)),
    drop: () => disconnects.forEach(listener => listener()),
  };
}

describe('VFS 页内截图宿主', () => {
  const start = {
    kind: 'start',
    source: 'data:image/png;base64,original',
    url: 'chrome-extension://test/vfs.html#/uploads/a.md',
    mode: 'region',
    canSaveToLibrary: true,
  } as const;
  const result = { png: 'data:image/png;base64,edited', state: { crop: { x: 0, y: 0, w: 1, h: 1 }, marks: [] } };

  beforeEach(() => {
    vi.resetModules();
    editImageMock.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  function stubChrome() {
    const messageListeners = new Set<(message: any) => boolean | void>();
    const connect = vi.fn(() => portDouble());
    vi.stubGlobal('location', { href: start.url });
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'test',
        connect,
        onMessage: {
          addListener: (listener: (message: any) => boolean | void) => messageListeners.add(listener),
          removeListener: (listener: (message: any) => boolean | void) => messageListeners.delete(listener),
        },
      },
    });
    return { connect, notify: (message: unknown) => messageListeners.forEach(listener => listener(message)) };
  }

  it('收到启动消息后反向连接 background 并在页内打开标注编辑器', async () => {
    const { connect, notify } = stubChrome();
    editImageMock.mockImplementation(async (_image: unknown, options: any) => {
      options.onReady?.();
      await options.onApply(result);
    });
    await import('./screenshot-host');
    notify({ kind: 'openCaptureEditor' });
    expect(connect).toHaveBeenCalledWith({ name: EDIT_CAPTURE });
    const port = connect.mock.results[0].value;
    port.deliver(start);
    await vi.waitFor(() => expect(editImageMock).toHaveBeenCalledOnce());
    const [image, options] = editImageMock.mock.calls[0];
    expect(image).toEqual({ source: start.source });
    expect(options.capture).toBe(true);
    expect(options.saveToLibrary).toBeTypeOf('function');
    await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith({ kind: 'ready' }));
    expect(port.postMessage).toHaveBeenCalledWith({ kind: 'apply', result });
    port.deliver({ kind: 'applied' });
    await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith({ kind: 'closed' }));
    expect(port.disconnect).toHaveBeenCalled();
  });

  it('start 里的页面地址与当前页不符时报 interrupted 且不开编辑器', async () => {
    const { notify } = stubChrome();
    await import('./screenshot-host');
    notify({ kind: 'openCaptureEditor' });
    const port = vi.mocked(chrome.runtime.connect).mock.results[0].value as ReturnType<typeof portDouble>;
    port.deliver({ ...start, url: 'chrome-extension://test/vfs.html#/other.md' });
    await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith({ kind: 'interrupted' }));
    expect(editImageMock).not.toHaveBeenCalled();
    port.drop();
    expect(port.disconnect).toHaveBeenCalled();
  });

  it('background 断开时中止页内编辑器', async () => {
    const { notify } = stubChrome();
    const opened = Promise.withResolvers<void>();
    editImageMock.mockImplementation(async (_image: unknown, options: any) => {
      options.onReady?.();
      opened.resolve();
      await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    await import('./screenshot-host');
    notify({ kind: 'openCaptureEditor' });
    const port = vi.mocked(chrome.runtime.connect).mock.results[0].value as ReturnType<typeof portDouble>;
    port.deliver(start);
    await opened.promise;
    const signal = editImageMock.mock.calls[0][1].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    port.drop();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
  });
});
