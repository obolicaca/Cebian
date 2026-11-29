import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { capturePage, type CaptureUpdate } from './protocol';

const result = {
  png: 'data:image/png;base64,AAAA',
  state: { crop: { x: 0, y: 0, w: 1, h: 1 }, marks: [] },
};

function fakePort() {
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

  it.each(['busy', 'unsupported'] as const)('returns %s as a normal result', async (kind) => {
    const browser = fakePort();
    const capture = capturePage('region', new AbortController().signal, vi.fn());
    await Promise.resolve();
    browser.incoming({ kind });
    await expect(capture).resolves.toBe(kind);
  });
});
