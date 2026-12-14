import { isValidSessionId } from '@/lib/utils';

const prefix = 'cebian-attachment-preview:';

// Port 校验扩展、页面和标签身份并管理生命周期。文件通过同源的一次性通道传递，
// 避免 Chrome Port 的 JSON 序列化和消息大小限制。
async function shareAttachmentPreview(
  navigate: (id: string) => Promise<number | undefined>,
  read: () => Promise<{ file: File; extracted?: string }>,
  signal: AbortSignal,
) {
  if (signal.aborted) return;
  const id = crypto.randomUUID();
  const key = `${prefix}${id}:`;
  const page = chrome.runtime.getURL('/vfs.html');
  const url = `${page}#attachment=${id}`;
  const clients = new Set<chrome.runtime.Port>();
  const target = navigate(id);

  async function deliver(port: chrome.runtime.Port) {
    const tabId = await target;
    if (tabId === undefined || port.sender?.tab?.id !== tabId) throw Error('Wrong preview tab');
    const tab = await chrome.tabs.get(tabId);
    if ((tab.pendingUrl || tab.url) !== url || !clients.has(port)) throw Error('Inactive preview');
    port.postMessage('ready');
    const { file, extracted } = await read();
    if (!clients.has(port)) return;
    const channel = new BroadcastChannel(port.name);
    try {
      channel.postMessage({ name: file.name, blob: file, extracted });
    } finally {
      channel.close();
    }
  }

  function connect(port: chrome.runtime.Port) {
    if (!port.name.startsWith(key) || !isValidSessionId(port.name.slice(key.length))) return;
    const sender = port.sender;
    if (sender?.id !== chrome.runtime.id || sender.frameId !== 0 || sender.url?.split('#')[0] !== page) {
      port.disconnect();
      return;
    }
    clients.add(port);
    port.onDisconnect.addListener(() => clients.delete(port));
    void deliver(port).catch(() => {
      if (clients.delete(port)) port.disconnect();
    });
  }

  function expire() {
    chrome.runtime.onConnect.removeListener(connect);
    signal.removeEventListener('abort', expire);
    for (const port of clients) port.disconnect();
    clients.clear();
  }
  signal.addEventListener('abort', expire, { once: true });
  chrome.runtime.onConnect.addListener(connect);
  try {
    if (await target === undefined) expire();
  } catch (error) {
    expire();
    throw error;
  }
}

function watchAttachmentPreview(id: string, onFile: (file: File, extracted?: string) => void, onExpired: () => void): () => void {
  if (!isValidSessionId(id)) {
    onExpired();
    return () => {};
  }
  const name = `${prefix}${id}:${crypto.randomUUID()}`;
  const channel = new BroadcastChannel(name);
  const port = chrome.runtime.connect({ name });
  let closed = false;
  // 其他扩展页面也会接到 connect，草稿已关闭时不能只依赖端口断开。
  const timeout = setTimeout(expire, 5000);
  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    channel.close();
    port.onDisconnect.removeListener(expire);
    port.disconnect();
  }
  function expire() {
    if (closed) return;
    stop();
    onExpired();
  }
  port.onDisconnect.addListener(expire);
  port.onMessage.addListener(message => {
    if (message === 'ready') clearTimeout(timeout);
  });
  channel.onmessageerror = expire;
  channel.onmessage = ({ data }) => {
    if (closed) return;
    if (!(data?.blob instanceof Blob) || typeof data.name !== 'string') return expire();
    clearTimeout(timeout);
    channel.close();
    onFile(new File([data.blob], data.name, { type: data.blob.type }), typeof data.extracted === 'string' ? data.extracted : undefined);
  };
  return stop;
}

export { shareAttachmentPreview, watchAttachmentPreview };
