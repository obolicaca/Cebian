import { afterEach, expect, it, vi } from 'vitest';
import { shareAttachmentPreview, watchAttachmentPreview } from './attachment-preview';

function listeners<T>() {
  const handlers = new Set<(value: T) => void>();
  return {
    addListener: (handler: (value: T) => void) => handlers.add(handler),
    removeListener: (handler: (value: T) => void) => handlers.delete(handler),
    emit: (value: T) => handlers.forEach(handler => handler(value)),
  };
}

function setup() {
  const owner = new AbortController();
  const onConnect = listeners<unknown>();
  const tab = { id: 5, url: '' };
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'test', getURL: (path: string) => 'chrome-extension://test' + path, onConnect,
      connect({ name }: { name: string }) {
        const onMessage = listeners<string>();
        const onDisconnect = listeners<void>();
        const port = { name, sender: { id: 'test', tab, frameId: 0, url: tab.url }, onMessage, onDisconnect,
          postMessage: onMessage.emit, disconnect: () => onDisconnect.emit() };
        queueMicrotask(() => onConnect.emit(port));
        return port;
      },
    },
    tabs: { get: async () => tab },
  });
  return { tab, owner };
}
afterEach(() => { vi.unstubAllGlobals(); });

it('delivers a file only to the owning preview tab and expires the open view on removal', async () => {
  const { tab, owner } = setup();
  const received = vi.fn();
  const expired = vi.fn();
  const read = async () => ({ file: new File(['draft text'], 'text.md', { type: 'text/markdown' }), extracted: 'full text' });
  let key = '';
  await shareAttachmentPreview(async id => {
    key = id;
    tab.url = `chrome-extension://test/vfs.html#attachment=${id}`;
    return tab.id;
  }, read, owner.signal);
  const stop = watchAttachmentPreview(key, received, expired);
  try {
    await vi.waitFor(() => expect(received).toHaveBeenCalledOnce());
    const file = received.mock.calls[0][0] as File;
    expect(file.name).toBe('text.md');
    expect(received.mock.calls[0][1]).toBe('full text');
    expect(await file.text()).toBe('draft text');
    expect(expired).not.toHaveBeenCalled();
    owner.abort();
    await vi.waitFor(() => expect(expired).toHaveBeenCalledOnce());
  } finally {
    stop();
    owner.abort();
  }
});

it('rejects another tab using a copied hash before reading any bytes', async () => {
  const { tab, owner } = setup();
  const read = vi.fn(async () => ({ file: new File(['private'], 'test.txt') }));
  const expired = vi.fn();
  let key = '';
  await shareAttachmentPreview(async id => {
    key = id;
    tab.url = `chrome-extension://test/vfs.html#attachment=${id}`;
    return tab.id;
  }, read, owner.signal);
  tab.id++;
  const stop = watchAttachmentPreview(key, vi.fn(), expired);
  try {
    await vi.waitFor(() => expect(expired).toHaveBeenCalledOnce());
    expect(read).not.toHaveBeenCalled();
  } finally {
    stop();
    owner.abort();
  }
});

it.each(['viewer', 'owner'])('drops late bytes when the %s disappears during a read', async side => {
  const { tab, owner } = setup();
  const pending = Promise.withResolvers<{ file: File }>();
  const read = vi.fn(() => pending.promise);
  const received = vi.fn();
  const expired = vi.fn();
  let key = '';
  await shareAttachmentPreview(async id => {
    key = id;
    tab.url = `chrome-extension://test/vfs.html#attachment=${id}`;
    return tab.id;
  }, read, owner.signal);
  const stop = watchAttachmentPreview(key, received, expired);
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    if (side === 'owner') owner.abort();
    else stop();
    pending.resolve({ file: new File(['late'], 'late.txt') });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(received).not.toHaveBeenCalled();
    expect(expired).toHaveBeenCalledTimes(side === 'owner' ? 1 : 0);
  } finally {
    stop();
    owner.abort();
  }
});
