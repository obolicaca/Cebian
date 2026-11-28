import { acquireDebugger } from '@/lib/browser/debugger-session';
import { isInjectablePage } from '@/lib/browser/tab-actions';
import { CAPTURE_PORT, EDIT_CAPTURE } from '@/lib/image-editor/protocol';

async function captureTarget(sender: chrome.runtime.MessageSender | undefined, panelWindowId: number | undefined) {
  const origin = sender?.tab;
  const windowId = origin?.windowId ?? panelWindowId;
  const query = windowId === undefined ? { lastFocusedWindow: true } : { windowId };
  const [active] = await chrome.tabs.query({ ...query, active: true });
  if (active && isInjectablePage(active.url)) return active;
  // A standalone chat can be tiled in Split View or opened from a web tab.
  if (!origin || origin.id !== active?.id || !origin.url?.startsWith(chrome.runtime.getURL(''))) {
    throw new Error('No active webpage');
  }
  const peers = (await chrome.tabs.query(query)).filter((tab) => isInjectablePage(tab.url));
  const inSplit = typeof origin.splitViewId === 'number' && origin.splitViewId >= 0;
  const split = inSplit ? peers.find((tab) => tab.splitViewId === origin.splitViewId) : undefined;
  const page = split ?? peers.find((tab) => tab.id === origin.openerTabId)
    ?? peers.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
  if (page?.id === undefined) throw new Error('No webpage in the chat window');
  return chrome.tabs.update(page.id, { active: true });
}

async function capture(tab: chrome.tabs.Tab & { id: number }) {
  const assertActivePage = async () => {
    const current = await chrome.tabs.get(tab.id);
    if (!current.active || current.url !== tab.url) throw new Error('The webpage changed during capture');
  };
  await assertActivePage();
  let source: string;
  try {
    source = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  } catch {
    const lease = await acquireDebugger(tab.id);
    try {
      await assertActivePage();
      const { data } = await lease.send<{ data: string }>('Page.captureScreenshot', {
        format: 'png', fromSurface: true, captureBeyondViewport: false,
      });
      source = 'data:image/png;base64,' + data;
    } finally {
      await lease.release();
    }
  }
  await assertActivePage();
  return source;
}

export function setupScreenshotCapture() {
  const activeCaptures = new Set<number>();

  chrome.runtime.onConnect.addListener((client) => {
    const sender = client.sender;
    if (client.name !== CAPTURE_PORT || sender?.url?.split(/[?#]/, 1)[0] !== chrome.runtime.getURL('/sidepanel.html')) return;
    let editor: chrome.runtime.Port | undefined;
    let tabId: number | undefined;
    let original: string;
    let disconnected = false;
    let started = false;
    let completed = false;
    client.onDisconnect.addListener(() => {
      disconnected = true;
      editor?.disconnect();
      if (tabId !== undefined) activeCaptures.delete(tabId);
    });
    async function start(windowId: number | undefined) {
      const tab = await captureTarget(sender, windowId);
      if (disconnected) return;
      if (!tab || tab.id === undefined || activeCaptures.has(tab.id)) throw new Error('Screenshot already open');
      tabId = tab.id;
      activeCaptures.add(tabId);
      let changed = false;
      const checkActivation = (active: { tabId: number; windowId: number }) => {
        if (active.windowId === tab.windowId && active.tabId !== tabId) changed = true;
      };
      const checkNavigation = (frame: chrome.webNavigation.WebNavigationFramedCallbackDetails) => {
        if (frame.tabId === tabId && frame.frameId === 0) changed = true;
      };
      chrome.tabs.onActivated.addListener(checkActivation);
      chrome.webNavigation.onCommitted.addListener(checkNavigation);
      try {
        const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
        if (!frame || frame.url !== tab.url) throw new Error('The webpage changed before capture');
        original = await capture({ ...tab, id: tabId });
        if (disconnected) return;
        const documentId = frame.documentId;
        const target = documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] };
        await chrome.scripting.executeScript({ target, files: ['/content-scripts/screenshot.js'] });
        if (disconnected) return;
        const current = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
        if (changed || !current || current.url !== frame.url || current.documentId !== documentId) {
          throw new Error('The webpage changed during capture');
        }
        editor = chrome.tabs.connect(tabId, documentId
          ? { name: EDIT_CAPTURE, documentId }
          : { name: EDIT_CAPTURE, frameId: 0 });
      } finally {
        chrome.tabs.onActivated.removeListener(checkActivation);
        chrome.webNavigation.onCommitted.removeListener(checkNavigation);
      }
      editor.onDisconnect.addListener(() => {
        if (!disconnected && !completed) client.postMessage({ kind: 'error' });
      });
      editor.onMessage.addListener((message) => {
        if (disconnected) return;
        if (message.kind === 'download') {
          const { png, filename } = message;
          void (async () => {
            let ok = false;
            try {
              if (typeof png === 'string' && png.startsWith('data:image/png;base64,') &&
                  typeof filename === 'string' && filename.endsWith('.png') && !/[\\/]/.test(filename)) {
                await chrome.downloads.download({ url: png, filename, conflictAction: 'uniquify' });
                ok = true;
              }
            } finally {
              if (!disconnected && !completed) editor?.postMessage({ kind: 'downloaded', ok });
            }
          })().catch(() => { /* The editor displays the failed acknowledgment. */ });
        } else if (message.kind === 'apply') client.postMessage({ ...message, original });
        else {
          completed = true;
          client.postMessage(message);
          // In a standalone chat we switched away temporarily to show the editor.
          // Respect any tab switch the user made while it was open.
          if (message.kind === 'closed' && sender?.tab?.id !== undefined) {
            const chat = sender.tab.id;
            void chrome.tabs.get(tab.id!).then((page) => {
              if (page.active && page.windowId === sender.tab?.windowId) {
                return chrome.tabs.update(chat, { active: true });
              }
            }).catch(() => {});
          }
        }
      });
      editor.postMessage({ kind: 'start', source: original, url: tab.url });
    }
    client.onMessage.addListener((message) => {
      if (message.kind === 'applied') {
        editor?.postMessage(message);
      } else if (message.kind === 'start' && !started) {
        started = true;
        void start(typeof message.windowId === 'number' ? message.windowId : undefined).catch(() => {
          if (!disconnected) client.postMessage({ kind: 'error' });
        });
      }
    });
  });
}
