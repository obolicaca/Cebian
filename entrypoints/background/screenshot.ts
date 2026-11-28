import { acquireDebugger } from '@/lib/browser/debugger-session';
import { isInjectablePage } from '@/lib/browser/tab-actions';
import { CAPTURE_PORT, EDIT_CAPTURE, type CaptureMode, type OpenCaptureEditor } from '@/lib/image-editor/protocol';
import { captureFullPage } from './full-page-screenshot';

// Chromium permits at most two captureVisibleTab calls per second, across all tabs.
const CAPTURE_SPACING_MS = 550;
let nextViewportCapture = 0;

async function captureVisiblePage(windowId: number | undefined, assertCurrent: () => Promise<void>) {
  const now = Date.now();
  const at = Math.max(now, nextViewportCapture);
  nextViewportCapture = at + CAPTURE_SPACING_MS;
  if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
  await assertCurrent();
  return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
}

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

async function capture(tab: chrome.tabs.Tab & { id: number }, mode: CaptureMode, target: chrome.scripting.InjectionTarget, assertCurrent: () => Promise<void>) {
  const assertActivePage = async () => {
    await assertCurrent();
    const current = await chrome.tabs.get(tab.id);
    if (!current.active || current.url !== tab.url) throw new Error('The webpage changed during capture');
  };
  await assertActivePage();
  if (mode === 'fullPage') {
    const source = await captureFullPage(target, assertActivePage, () => captureVisiblePage(tab.windowId, assertActivePage));
    await assertActivePage();
    return source;
  }
  let source: string;
  try {
    source = await captureVisiblePage(tab.windowId, assertActivePage);
  } catch {
    await assertActivePage();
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
    let pageChanged = false;
    let preparing = false;
    client.onDisconnect.addListener(() => {
      disconnected = true;
      editor?.disconnect();
      if (!preparing && tabId !== undefined) activeCaptures.delete(tabId);
    });
    function returnToComposer() {
      const chat = sender?.tab;
      const chatId = chat?.id;
      if (chatId === undefined || tabId === undefined || chatId === tabId) return;
      void chrome.tabs.get(tabId).then((page) => {
        if (page.active && page.windowId === chat?.windowId) return chrome.tabs.update(chatId, { active: true });
      }).catch(() => {});
    }

    async function start(windowId: number | undefined, mode: CaptureMode) {
      const tab = await captureTarget(sender, windowId);
      if (disconnected) return;
      if (!tab || tab.id === undefined || activeCaptures.has(tab.id)) throw new Error('Screenshot already open');
      tabId = tab.id;
      const captureTabId = tabId;
      activeCaptures.add(captureTabId);
      preparing = true;
      const checkActivation = (active: { tabId: number; windowId: number }) => {
        if (active.windowId === tab.windowId && active.tabId !== captureTabId) pageChanged = true;
      };
      const checkNavigation = (frame: chrome.webNavigation.WebNavigationFramedCallbackDetails) => {
        if (frame.tabId === captureTabId && frame.frameId === 0) pageChanged = true;
      };
      chrome.tabs.onActivated.addListener(checkActivation);
      chrome.webNavigation.onCommitted.addListener(checkNavigation);
      try {
        const frame = await chrome.webNavigation.getFrame({ tabId: captureTabId, frameId: 0 });
        if (!frame || frame.url !== tab.url) throw new Error('The webpage changed before capture');
        const assertCurrent = async () => {
          const current = await chrome.webNavigation.getFrame({ tabId: captureTabId, frameId: 0 });
          if (disconnected || pageChanged || !current || current.url !== frame.url || current.documentId !== frame.documentId) {
            throw new Error('The webpage changed during capture');
          }
        };
        const documentId = frame.documentId;
        const target = documentId ? { tabId: captureTabId, documentIds: [documentId] } : { tabId: captureTabId, frameIds: [0] };
        original = await capture({ ...tab, id: captureTabId }, mode, target, assertCurrent);
        if (disconnected) return;
        await chrome.scripting.executeScript({ target, files: ['/content-scripts/screenshot.js'] });
        if (disconnected) return;
        await assertCurrent();
        editor = chrome.tabs.connect(captureTabId, documentId
          ? { name: EDIT_CAPTURE, documentId }
          : { name: EDIT_CAPTURE, frameId: 0 });
      } finally {
        chrome.tabs.onActivated.removeListener(checkActivation);
        chrome.webNavigation.onCommitted.removeListener(checkNavigation);
        preparing = false;
        if (disconnected) activeCaptures.delete(captureTabId);
      }
      editor.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        if (!disconnected && !completed) {
          completed = true;
          client.postMessage({ kind: 'interrupted' });
        }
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
          if (message.kind === 'closed' || message.kind === 'error') returnToComposer();
        }
      });
      editor.postMessage({ kind: 'start', source: original, url: tab.url, mode } satisfies OpenCaptureEditor);
    }
    client.onMessage.addListener((message) => {
      if (message.kind === 'applied') {
        editor?.postMessage(message);
      } else if (message.kind === 'start' && !started) {
        started = true;
        const mode = message.mode === 'viewport' || message.mode === 'fullPage' ? message.mode : 'region';
        void start(typeof message.windowId === 'number' ? message.windowId : undefined, mode).catch(() => {
          if (disconnected) return;
          client.postMessage({ kind: pageChanged ? 'interrupted' : 'error' });
          if (!pageChanged) returnToComposer();
        });
      }
    });
  });
}
