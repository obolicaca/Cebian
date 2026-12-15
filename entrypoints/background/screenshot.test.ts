import { expect, it, vi } from 'vitest';
import { editImage } from '@/components/image-editor/session';
import { CAPTURE_PORT, capturePage } from '@/lib/image-editor/protocol';
import screenshot from '../screenshot.content/index';
import { setupScreenshotCapture } from './screenshot';

vi.mock('@/lib/i18n', () => ({ initI18n: async () => {}, t: (key: string) => key }));
vi.mock('@/components/image-editor/session', () => ({ editImage: vi.fn() }));

function event() {
  const handlers = new Set<(message: unknown) => void>();
  return {
    addListener: (handler: (message: unknown) => void) => handlers.add(handler),
    removeListener: (handler: (message: unknown) => void) => handlers.delete(handler),
    emit: (message?: unknown) => handlers.forEach(handler => handler(message)),
  };
}

it('bridges live editor saves through both screenshot ports, including retry and disconnect', async () => {
  const onConnect = event();
  const tab = { id: 1, windowId: 2, url: 'https://example.org/', active: true };
  const getURL = (path: string) => 'chrome-extension://test' + path;
  function connect({ name }: { name: string }) {
    const incoming = event();
    const outgoing = event();
    const onDisconnect = event();
    const shared = { name, onDisconnect, disconnect: () => onDisconnect.emit() };
    onConnect.emit({ ...shared, sender: { url: getURL('/sidepanel.html') }, onMessage: outgoing, postMessage: incoming.emit });
    return { ...shared, onMessage: incoming, postMessage: outgoing.emit };
  }
  vi.stubGlobal('createImageBitmap', async () => ({ close: vi.fn() }));
  vi.stubGlobal('FileReader', class {
    result?: string;
    onload?: () => void;
    async readAsDataURL(blob: Blob) {
      this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`;
      this.onload?.();
    }
  });
  const page = new EventTarget();
  vi.stubGlobal('window', page);
  vi.stubGlobal('location', { href: tab.url });
  vi.stubGlobal('chrome', {
    runtime: { id: 'test', onConnect, getURL, connect },
    windows: { getCurrent: async () => ({ id: 2 }) },
    tabs: {
      query: async () => [tab], get: async () => tab, captureVisibleTab: async () => 'original',
      onActivated: event(), onRemoved: event(), connect: (_id: number, options: { name: string }) => connect(options),
    },
    scripting: { executeScript: async () => {} },
    webNavigation: { onCommitted: event(), getFrame: async () => ({ url: tab.url, documentId: 'doc' }) },
  });
  const controller = new AbortController();
  const dialog = Promise.withResolvers<void>();
  const save = vi.fn((_blob: Blob, _dismiss: AbortSignal) => dialog.promise)
    .mockRejectedValueOnce(Error('failed'))
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce((_blob, dismiss) => new Promise<void>(resolve => {
      dismiss.addEventListener('abort', () => resolve(), { once: true });
    }));
  const apply = vi.fn();
  const invalidate = vi.fn();
  try {
    setupScreenshotCapture();
    screenshot.main({ onInvalidated: invalidate } as unknown as NonNullable<Parameters<typeof screenshot.main>[0]>);
    vi.mocked(editImage).mockImplementation(async (_, options) => {
      options.onReady?.();
      await new Promise<void>(resolve => options.signal.addEventListener('abort', () => resolve()));
    });
    const capture = capturePage('region', controller.signal, apply, save);
    await vi.waitFor(() => expect(editImage).toHaveBeenCalledOnce());
    const { saveToLibrary, signal } = vi.mocked(editImage).mock.calls[0][1];
    expect(saveToLibrary).toBeTypeOf('function');
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const png = new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: 'image/png' });
    await expect(saveToLibrary!(new Blob(['bad'], { type: 'image/png' }))).rejects.toThrow();
    const oversized = png.slice(0, png.size, 'image/png');
    vi.spyOn(oversized, 'size', 'get').mockReturnValue(48 * 1024 * 1024);
    const read = vi.spyOn(oversized, 'arrayBuffer');
    await expect(saveToLibrary!(oversized)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    await expect(saveToLibrary!(png)).rejects.toThrow();
    // 解码由浏览器桩负责，传输层必须原样保留超过聊天附件上限的字节。
    const large = new Blob([png, new Uint8Array(5 * 1024 * 1024)], { type: 'image/png' });
    await expect(saveToLibrary!(large)).resolves.toBeUndefined();
    const cancel = saveToLibrary!(png);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(3));
    const underlyingPage = vi.fn();
    page.addEventListener('keydown', underlyingPage);
    const key = (key: string) => Object.assign(new Event('keydown', { cancelable: true }), { key });
    expect(page.dispatchEvent(key('Enter'))).toBe(true);
    expect(page.dispatchEvent(key('Escape'))).toBe(false);
    expect(underlyingPage).toHaveBeenCalledOnce();
    await expect(cancel).resolves.toBeUndefined();
    expect(save.mock.calls[2]).toHaveLength(2);
    expect(save.mock.calls[2][1].aborted).toBe(true);
    expect(page.dispatchEvent(key('Escape'))).toBe(true);
    const pending = saveToLibrary!(png);
    await expect(saveToLibrary!(png)).rejects.toThrow();
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(4));
    expect(save.mock.calls[1][0].size).toBe(large.size);
    expect(await save.mock.calls[2][0].arrayBuffer()).toEqual(await png.arrayBuffer());
    expect(signal.aborted).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    controller.abort();
    await expect(pending).rejects.toThrow();
    await expect(capture).resolves.toBe('closed');
  } finally {
    controller.abort();
    dialog.resolve();
    invalidate.mock.calls[0]?.[0]();
    vi.unstubAllGlobals();
  }
});

it('shows standalone saves in chat and only returns to the capture while both tabs still qualify', async () => {
  const onConnect = event();
  const getURL = (path: string) => 'chrome-extension://test' + path;
  const chat = { id: 1, windowId: 7, url: getURL('/sidepanel.html'), active: true, openerTabId: 2 };
  const capture = { id: 2, windowId: 7, url: 'https://example.org/', active: false };
  const viewer = { id: 3, windowId: 7, url: getURL('/vfs.html'), active: false };
  const tabs = [chat, capture, viewer];
  const activate = (id: number) => {
    for (const tab of tabs) tab.active = tab.id === id;
  };
  const editor = { onMessage: event(), onDisconnect: event(), postMessage: vi.fn(), disconnect: vi.fn() };
  const client = {
    name: CAPTURE_PORT, sender: { tab: { ...chat }, url: chat.url }, onMessage: event(), onDisconnect: event(),
    postMessage: vi.fn(), disconnect: vi.fn(),
  };
  vi.stubGlobal('chrome', {
    runtime: { id: 'test', onConnect, getURL },
    tabs: {
      query: async ({ active }: { active?: boolean }) => tabs.filter(tab => !active || tab.active),
      get: async (id: number) => tabs.find(tab => tab.id === id), update: async (id: number) => activate(id),
      captureVisibleTab: async () => 'original', connect: () => editor, onActivated: event(), onRemoved: event(),
    },
    scripting: { executeScript: async () => {} },
    webNavigation: { onCommitted: event(), getFrame: async () => ({ url: capture.url, documentId: 'doc' }) },
  });
  try {
    setupScreenshotCapture();
    onConnect.emit(client);
    client.onMessage.emit({ kind: 'start', mode: 'region', canSaveToLibrary: true });
    await vi.waitFor(() => expect(editor.postMessage).toHaveBeenCalledOnce());
    const save = { kind: 'saveToLibrary', png: 'data:image/png;base64,iVBORw0KGgo=' };
    const dismissed = { kind: 'libraryDismissed', ok: true };
    editor.postMessage.mockClear();
    editor.onMessage.emit(save);
    editor.onMessage.emit({ kind: 'cancelLibrarySave' });
    await vi.waitFor(() => expect(editor.postMessage).toHaveBeenCalledWith(dismissed));
    expect(client.postMessage).not.toHaveBeenCalled();
    expect(capture.active).toBe(true);
    for (const action of ['cancel', 'view', 'move']) {
      activate(capture.id);
      client.postMessage.mockClear();
      editor.postMessage.mockClear();
      editor.onMessage.emit(save);
      await vi.waitFor(() => expect(client.postMessage).toHaveBeenCalledWith({ ...save, switchedFromComposer: true }));
      expect(chat.active).toBe(true);
      if (action === 'view') activate(viewer.id);
      if (action === 'move') capture.windowId++;
      client.onMessage.emit(dismissed);
      await vi.waitFor(() => expect(editor.postMessage).toHaveBeenCalledWith(dismissed));
      expect(capture.active).toBe(action === 'cancel');
      expect(viewer.active).toBe(action === 'view');
    }
  } finally {
    client.onDisconnect.emit();
    vi.unstubAllGlobals();
  }
});
