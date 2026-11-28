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

  it('still reports an explicit capture failure', async () => {
    const browser = fakePort();
    const capture = capturePage('region', new AbortController().signal, vi.fn());
    await Promise.resolve();
    browser.incoming({ kind: 'error' });
    await expect(capture).rejects.toThrow('Could not capture the active tab');
  });
});
