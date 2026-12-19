import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capturePage, type CaptureUpdate } from './protocol';

const result = {
  png: 'data:image/png;base64,AAAA',
  state: { crop: { x: 0, y: 0, w: 1, h: 1 }, marks: [] },
};

function fakePort() {
  vi.stubGlobal('window', new EventTarget());
  let incoming: (update: CaptureUpdate) => void = () => {};
  let disconnected: () => void = () => {};
  const port = {
    onMessage: { addListener: vi.fn((listener) => { incoming = listener; }) },
    onDisconnect: { addListener: vi.fn((listener) => { disconnected = listener; }) },
    disconnect: vi.fn(),
    postMessage: vi.fn(),
  };
  const connect = vi.fn(() => port);
  vi.stubGlobal('chrome', {
    windows: { getCurrent: async () => ({ id: 7 }) },
    runtime: { id: 'extension', connect },
  });
  return { port, connect, incoming: (update: CaptureUpdate) => incoming(update), disconnected: () => disconnected() };
}

describe('screenshot session transport', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('ends cleanly when the background disconnects and stops sending heartbeats', async () => {
    const browser = fakePort();
    const capture = capturePage('region', new AbortController().signal, vi.fn());
    await Promise.resolve();
    browser.disconnected();
    await expect(capture).resolves.toBe('interrupted');
    vi.advanceTimersByTime(30_000);
    expect(browser.port.postMessage).toHaveBeenCalledExactlyOnceWith({ kind: 'start', windowId: 7, mode: 'region' });
  });

  it('keeps the accepted screenshot when the background stops before acknowledging close', async () => {
    const browser = fakePort();
    const save = vi.fn(() => undefined);
    const capture = capturePage('fullPage', new AbortController().signal, save);
    await Promise.resolve();
    expect(browser.port.postMessage).toHaveBeenCalledExactlyOnceWith({ kind: 'start', windowId: 7, mode: 'fullPage' });
    browser.incoming({ kind: 'apply', original: result.png, result });
    browser.disconnected();
    await expect(capture).resolves.toBe('closed');
    expect(save).toHaveBeenCalledExactlyOnceWith(result.png, result);
  });

  it('surfaces the displayable reason when the background refuses the capture mode', async () => {
    const browser = fakePort();
    const capture = capturePage('fullPage', new AbortController().signal, vi.fn());
    await Promise.resolve();
    browser.incoming({ kind: 'unsupported', reason: 'chat.composer.screenshotFullPageVfsUnavailable' });
    await expect(capture).resolves.toEqual({ kind: 'unsupported', reason: 'chat.composer.screenshotFullPageVfsUnavailable' });
    expect(browser.port.disconnect).toHaveBeenCalledOnce();
  });

  it('settles if a heartbeat races a closed port', async () => {
    const browser = fakePort();
    const capture = capturePage('region', new AbortController().signal, vi.fn());
    await Promise.resolve();
    browser.port.postMessage.mockImplementationOnce(() => { throw new Error('Attempting to use a disconnected port object'); });
    vi.advanceTimersByTime(15_000);
    await expect(capture).resolves.toBe('interrupted');
    expect(browser.port.disconnect).toHaveBeenCalledOnce();
  });

  it('allows retry after connect reports an invalidated context', async () => {
    const browser = fakePort();
    browser.connect.mockImplementationOnce(() => { throw new Error('Extension context invalidated.'); });
    const signal = new AbortController().signal;

    await expect(capturePage('region', signal, vi.fn())).resolves.toBe('interrupted');

    const retry = capturePage('region', signal, vi.fn());
    await Promise.resolve();
    browser.incoming({ kind: 'closed' });
    await expect(retry).resolves.toBe('closed');
  });

  it('settles when the port disappears during cleanup after a screenshot was saved', async () => {
    const browser = fakePort();
    const save = vi.fn();
    const capture = capturePage('region', new AbortController().signal, save);
    await Promise.resolve();
    browser.incoming({ kind: 'apply', original: result.png, result });
    browser.port.disconnect.mockImplementationOnce(() => { throw new Error('Extension context invalidated.'); });

    expect(() => browser.incoming({ kind: 'closed' })).not.toThrow();
    await expect(capture).resolves.toBe('closed');
    expect(save).toHaveBeenCalledOnce();
  });

  it('reports an unexpected cleanup failure without leaving the capture pending', async () => {
    const browser = fakePort();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = new Error('Unexpected disconnect failure');
    try {
      const capture = capturePage('region', new AbortController().signal, vi.fn());
      await Promise.resolve();
      browser.port.disconnect.mockImplementationOnce(() => { throw error; });
      browser.incoming({ kind: 'closed' });
      await expect(capture).resolves.toBe('closed');
      expect(warn).toHaveBeenCalledExactlyOnceWith('[Screenshot] Could not disconnect the port', error);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not hide unexpected failures opening the capture connection', async () => {
    const browser = fakePort();
    browser.connect.mockImplementationOnce(() => { throw new Error('Unexpected connection failure'); });
    await expect(capturePage('region', new AbortController().signal, vi.fn())).rejects.toThrow('Unexpected connection failure');
  });

  it('reports a message failure that is not a disconnected port', async () => {
    const browser = fakePort();
    browser.port.postMessage.mockImplementationOnce(() => { throw new Error('Message length exceeded'); });
    await expect(capturePage('region', new AbortController().signal, vi.fn())).rejects.toThrow('Could not send the screenshot request');
  });

  it('still reports an explicit capture failure', async () => {
    const browser = fakePort();
    const capture = capturePage('region', new AbortController().signal, vi.fn());
    await Promise.resolve();
    browser.incoming({ kind: 'error' });
    await expect(capture).rejects.toThrow('Could not capture the active tab');
  });

  it('releases a screenshot whose background never acknowledges or disconnects', async () => {
    const browser = fakePort();
    browser.port.postMessage.mockImplementation(() => browser.incoming({ kind: 'pong' }));
    const capture = capturePage('region', new AbortController().signal, vi.fn());
    const settled = vi.fn();
    void capture.then(settled);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith('interrupted');
    expect(browser.port.disconnect).toHaveBeenCalledOnce();
  });

  it('allows the ready editor to sit idle while the background replies', async () => {
    const browser = fakePort();
    const capture = capturePage('region', new AbortController().signal, vi.fn());
    await Promise.resolve();
    browser.incoming({ kind: 'ready' });
    browser.port.postMessage.mockImplementation(() => browser.incoming({ kind: 'pong' }));
    await vi.advanceTimersByTimeAsync(90_000);
    expect(browser.port.disconnect).not.toHaveBeenCalled();
    browser.incoming({ kind: 'closed' });
    await expect(capture).resolves.toBe('closed');
  });

  it('probes a ready editor after a wall clock jump before declaring it disconnected', async () => {
    const browser = fakePort();
    const capture = capturePage('region', new AbortController().signal, vi.fn());
    await Promise.resolve();
    browser.incoming({ kind: 'ready' });
    browser.port.postMessage.mockImplementation(() => browser.incoming({ kind: 'pong' }));
    vi.setSystemTime(Date.now() + 300_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(browser.port.postMessage).toHaveBeenLastCalledWith({ kind: 'ping' });
    expect(browser.port.disconnect).not.toHaveBeenCalled();
    browser.incoming({ kind: 'closed' });
    await expect(capture).resolves.toBe('closed');
  });

  it('ends a ready session that stops receiving heartbeat replies', async () => {
    const browser = fakePort();
    const capture = capturePage('region', new AbortController().signal, vi.fn());
    await Promise.resolve();
    browser.incoming({ kind: 'ready' });
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(capture).resolves.toBe('interrupted');
    expect(browser.port.disconnect).toHaveBeenCalledOnce();
  });

  it('closes after saving if the editor never replies, without accepting a duplicate', async () => {
    const browser = fakePort();
    const save = vi.fn();
    const capture = capturePage('region', new AbortController().signal, save);
    await Promise.resolve();
    const update = { kind: 'apply', original: result.png, result } as const;
    browser.incoming(update);
    browser.incoming(update);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(capture).resolves.toBe('closed');
    expect(save).toHaveBeenCalledOnce();
  });

  it.each(['busy'] as const)('returns %s as a normal result', async (kind) => {
    const browser = fakePort();
    const capture = capturePage('region', new AbortController().signal, vi.fn());
    await Promise.resolve();
    browser.incoming({ kind });
    await expect(capture).resolves.toBe(kind);
  });

  it('unsupported 统一为带原因的对象（缺省原因回落通用文案）', async () => {
    const browser = fakePort();
    const capture = capturePage('region', new AbortController().signal, vi.fn());
    await Promise.resolve();
    browser.incoming({ kind: 'unsupported' });
    await expect(capture).resolves.toEqual({ kind: 'unsupported', reason: 'chat.composer.screenshotUnsupported' });
  });
});

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

it('waits for library dismissal without applying or closing the live editor', async () => {
  const browser = fakePort();
  vi.stubGlobal('createImageBitmap', async () => ({ close: vi.fn() }));
  const dialog = Promise.withResolvers<void>();
  const save = vi.fn((_blob: Blob) => dialog.promise);
  const apply = vi.fn();
  const controller = new AbortController();
  try {
    const capture = capturePage('viewport', controller.signal, apply, save);
    await Promise.resolve();
    browser.incoming({ kind: 'ready' });
    browser.incoming({ kind: 'saveToLibrary', png });
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    const [blob] = save.mock.calls[0];
    expect(blob.type).toBe('image/png');
    expect(await blob.arrayBuffer()).toEqual(Uint8Array.from(atob(png.split(',')[1]), c => c.charCodeAt(0)).buffer);
    expect(browser.port.postMessage).toHaveBeenCalledTimes(1);
    dialog.resolve();
    await vi.waitFor(() => expect(browser.port.postMessage).toHaveBeenLastCalledWith({ kind: 'libraryDismissed', ok: true }));
    expect(apply).not.toHaveBeenCalled();
    expect(browser.port.disconnect).not.toHaveBeenCalled();
    browser.incoming({ kind: 'apply', original: result.png, result });
    expect(apply).toHaveBeenCalledOnce();
    browser.incoming({ kind: 'closed' });
    await expect(capture).resolves.toBe('closed');
  } finally {
    controller.abort();
    vi.unstubAllGlobals();
  }
});

it('rejects invalid or oversized PNGs, allows retry, and drops late dismissal after disconnect', async () => {
  const browser = fakePort();
  vi.stubGlobal('createImageBitmap', async () => ({ close: vi.fn() }));
  const dialog = Promise.withResolvers<void>();
  const save = vi.fn(() => dialog.promise);
  const controller = new AbortController();
  try {
    const capture = capturePage('region', controller.signal, vi.fn(), save);
    await Promise.resolve();
    browser.incoming({ kind: 'ready' });
    for (const invalid of [result.png, png.replace('image/png', 'image/jpeg'), png + '!', png + 'A'.repeat(64 * 1024 * 1024)]) {
      browser.incoming({ kind: 'saveToLibrary', png: invalid });
      expect(save).not.toHaveBeenCalled();
      expect(browser.port.postMessage).toHaveBeenLastCalledWith({ kind: 'libraryDismissed', ok: false });
    }
    browser.incoming({ kind: 'saveToLibrary', png });
    browser.incoming({ kind: 'saveToLibrary', png });
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    browser.disconnected();
    await expect(capture).resolves.toBe('interrupted');
    dialog.resolve();
    await Promise.resolve();
    expect(browser.port.postMessage).toHaveBeenCalledTimes(5);
  } finally {
    controller.abort();
    vi.unstubAllGlobals();
  }
});

it('allows retry after a decode error and releases a late bitmap without opening the dialog', async () => {
  const browser = fakePort();
  const bitmap = Promise.withResolvers<{ close: () => void }>();
  const decode = vi.fn(() => bitmap.promise).mockRejectedValueOnce(Error('corrupt PNG'));
  vi.stubGlobal('createImageBitmap', decode);
  const controller = new AbortController();
  const save = vi.fn();
  try {
    const capture = capturePage('region', controller.signal, vi.fn(), save);
    await Promise.resolve();
    browser.incoming({ kind: 'ready' });
    const bytes = atob(png.split(',')[1]);
    const corrupt = 'data:image/png;base64,' + btoa(bytes.slice(0, 16) + '\0'.repeat(40) + bytes.slice(-12));
    browser.incoming({ kind: 'saveToLibrary', png: corrupt });
    await vi.waitFor(() => expect(browser.port.postMessage).toHaveBeenLastCalledWith({ kind: 'libraryDismissed', ok: false }));
    browser.incoming({ kind: 'saveToLibrary', png });
    expect(decode).toHaveBeenCalledTimes(2);
    browser.disconnected();
    await expect(capture).resolves.toBe('interrupted');
    const close = vi.fn();
    bitmap.resolve({ close });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(save).not.toHaveBeenCalled();
    expect(browser.port.postMessage).toHaveBeenCalledTimes(2);
  } finally {
    controller.abort();
    vi.unstubAllGlobals();
  }
});

it('acknowledges Escape during decode as dismissal and gives the next save a fresh signal', async () => {
  const browser = fakePort();
  const bitmap = Promise.withResolvers<{ close: () => void }>();
  vi.stubGlobal('createImageBitmap', () => bitmap.promise);
  const controller = new AbortController();
  const save = vi.fn(async (_png: Blob, _dismiss: AbortSignal, _switchedFromComposer?: boolean) => {});
  try {
    const capture = capturePage('region', controller.signal, vi.fn(), save);
    await Promise.resolve();
    browser.incoming({ kind: 'ready' });
    browser.incoming({ kind: 'cancelLibrarySave' });
    browser.incoming({ kind: 'saveToLibrary', png });
    browser.incoming({ kind: 'cancelLibrarySave' });
    const close = vi.fn();
    bitmap.resolve({ close });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(save).not.toHaveBeenCalled();
    expect(browser.port.postMessage).toHaveBeenLastCalledWith({ kind: 'libraryDismissed', ok: true });
    browser.incoming({ kind: 'saveToLibrary', png, switchedFromComposer: true });
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][1].aborted).toBe(false);
    expect(save.mock.calls[0][2]).toBe(true);
    controller.abort();
    await expect(capture).resolves.toBe('closed');
  } finally {
    controller.abort();
    vi.unstubAllGlobals();
  }
});

it('handles Escape in the activated chat during decoding and releases the key afterward', async () => {
  const browser = fakePort();
  const chat = new EventTarget();
  vi.stubGlobal('window', chat);
  const bitmap = Promise.withResolvers<{ close: () => void }>();
  vi.stubGlobal('createImageBitmap', () => bitmap.promise);
  const controller = new AbortController();
  const save = vi.fn();
  const escape = () => chat.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }));
  try {
    const capture = capturePage('region', controller.signal, vi.fn(), save);
    await Promise.resolve();
    browser.incoming({ kind: 'ready' });
    browser.incoming({ kind: 'saveToLibrary', png });
    expect(escape()).toBe(false);
    bitmap.resolve({ close: vi.fn() });
    await vi.waitFor(() => expect(browser.port.postMessage).toHaveBeenLastCalledWith({ kind: 'libraryDismissed', ok: true }));
    expect(save).not.toHaveBeenCalled();
    expect(escape()).toBe(true);
    controller.abort();
    await expect(capture).resolves.toBe('closed');
  } finally {
    controller.abort();
    vi.unstubAllGlobals();
  }
});
