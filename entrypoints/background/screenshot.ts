import { acquireDebugger } from '@/lib/browser/debugger-session';
import { saveDownload } from '@/lib/browser/downloads';
import { isInjectablePage } from '@/lib/browser/tab-actions';
import { isExtensionPageSender } from '@/lib/ipc/sender';
import { isVfsPageUrl, screenshotModeUnavailable } from '@/lib/image-editor/capture-target';
import { CAPTURE_PORT, EDIT_CAPTURE, OPEN_VFS_CAPTURE_EDITOR, disconnectScreenshotPort, postScreenshotMessage, isScreenshotPng, type CaptureMode, type CaptureUpdate, type OpenCaptureEditor, type OpenVfsCaptureEditor } from '@/lib/image-editor/protocol';
import { captureFullPage, FULL_PAGE_RESTORE_IDLE_MS } from './full-page-screenshot';

// Chromium permits at most two captureVisibleTab calls per second, across all tabs.
const CAPTURE_SPACING_MS = 550;
let nextViewportCapture = 0;

async function captureVisiblePage(windowId: number | undefined, assertCurrent: () => Promise<void>) {
  await assertCurrent();
  let remaining = nextViewportCapture - performance.now();
  while (remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, remaining));
    await assertCurrent();
    remaining = nextViewportCapture - performance.now();
  }
  nextViewportCapture = performance.now() + CAPTURE_SPACING_MS;
  return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
}

async function captureTarget(sender: chrome.runtime.MessageSender | undefined, panelWindowId: number | undefined) {
  const origin = sender?.tab;
  const windowId = origin?.windowId ?? panelWindowId;
  const query = windowId === undefined ? { lastFocusedWindow: true } : { windowId };
  const [active] = await chrome.tabs.query({ ...query, active: true });
  if (active && isInjectablePage(active.url)) return { tab: active, switchedFromComposer: false };
  // VFS 预览页无法注入 content script，但 captureVisibleTab 可用：原地捕获，标注由页内宿主承接。
  if (active && isVfsPageUrl(active.url)) return { tab: active, switchedFromComposer: false };
  // A standalone chat can be tiled in Split View or opened from a web tab.
  if (!origin || origin.id !== active?.id || !origin.url?.startsWith(chrome.runtime.getURL(''))) {
    return;
  }
  const peers = (await chrome.tabs.query(query)).filter((tab) => isInjectablePage(tab.url));
  const inSplit = typeof origin.splitViewId === 'number' && origin.splitViewId >= 0;
  const split = inSplit ? peers.find((tab) => tab.splitViewId === origin.splitViewId) : undefined;
  const page = split ?? peers.find((tab) => tab.id === origin.openerTabId)
    ?? peers.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
  if (page?.id === undefined) return;
  return { tab: page, switchedFromComposer: true };
}

async function capture(tab: chrome.tabs.Tab & { id: number }, mode: CaptureMode, target: chrome.scripting.InjectionTarget, assertCurrent: () => Promise<void>, signal: AbortSignal) {
  await assertCurrent();
  if (mode === 'fullPage') {
    const source = await captureFullPage(target, assertCurrent, () => captureVisiblePage(tab.windowId, assertCurrent), signal);
    await assertCurrent();
    return source;
  }
  let source: string;
  try {
    source = await captureVisiblePage(tab.windowId, assertCurrent);
  } catch {
    await assertCurrent();
    const lease = await acquireDebugger(tab.id);
    try {
      await assertCurrent();
      const { data } = await lease.send<{ data: string }>('Page.captureScreenshot', {
        format: 'png', fromSurface: true, captureBeyondViewport: false,
      });
      source = 'data:image/png;base64,' + data;
    } finally {
      await lease.release();
    }
  }
  await assertCurrent();
  return source;
}

export function setupScreenshotCapture() {
  const activeCaptures = new Map<number, symbol>();
  // VFS 页内宿主收到启动通知后反向连接 EDIT_CAPTURE；按 tabId 一次性认领，网页路径不受影响。
  const pendingVfsEditors = new Map<number, (port: chrome.runtime.Port) => void>();

  chrome.runtime.onConnect.addListener((client) => {
    const sender = client.sender;
    if (client.name === EDIT_CAPTURE) {
      const viewerTabId = sender?.tab?.id;
      const accept = viewerTabId !== undefined && sender !== undefined && isExtensionPageSender(sender) && isVfsPageUrl(sender.url)
        ? pendingVfsEditors.get(viewerTabId) : undefined;
      if (accept && viewerTabId !== undefined) {
        pendingVfsEditors.delete(viewerTabId);
        accept(client);
      } else {
        disconnectScreenshotPort(client);
      }
      return;
    }
    if (client.name !== CAPTURE_PORT || sender?.url?.split(/[?#]/, 1)[0] !== chrome.runtime.getURL('/sidepanel.html')) return;
    let editor: chrome.runtime.Port | undefined;
    let tabId: number | undefined;
    let original: string;
    let tabUrl: string | undefined;
    let captureMode: CaptureMode = 'region';
    let switchedFromComposer = false;
    let disconnected = false;
    let started = false;
    let completed = false;
    let canSaveToLibrary = false;
    let saving: 'activating' | 'pending' | 'returning' | undefined;
    let cancelDuringActivation = false;
    let pageChanged = false;
    let preparing = false;
    let stopWatchingPage: (() => void) | undefined;
    const owner = Symbol();
    const controller = new AbortController();
    let releaseDeadline: ReturnType<typeof setTimeout> | undefined;
    function freeCapture() {
      clearTimeout(releaseDeadline);
      if (tabId !== undefined && pendingVfsEditors.get(tabId) === acceptVfsEditor) pendingVfsEditors.delete(tabId);
      if (tabId !== undefined && activeCaptures.get(tabId) === owner) activeCaptures.delete(tabId);
    }
    function release() {
      if (disconnected) return;
      disconnected = true;
      controller.abort();
      stopWatchingPage?.();
      if (editor) disconnectScreenshotPort(editor);
      // Let the full-page cleanup restore the document first, even if a browser API never settles.
      if (preparing) releaseDeadline = setTimeout(freeCapture, FULL_PAGE_RESTORE_IDLE_MS + 1000);
      else freeCapture();
      if (!completed && !pageChanged) returnToComposer();
    }
    client.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      release();
    });
    function sendToClient(update: CaptureUpdate) {
      if (disconnected) return;
      const delivery = postScreenshotMessage(client, update);
      if (delivery === 'sent') return;
      if (delivery === 'failed' && update.kind === 'apply') return finish('error');
      release();
      disconnectScreenshotPort(client);
    }
    function finish(kind: 'closed' | 'interrupted' | 'unsupported' | 'busy' | 'error', reason?: string) {
      if (completed || disconnected) return;
      completed = true;
      sendToClient(reason === undefined ? { kind } : { kind: 'unsupported', reason });
      if (!pageChanged) returnToComposer();
    }
    function sendToEditor(message: unknown) {
      const delivery = editor ? postScreenshotMessage(editor, message) : 'disconnected';
      if (delivery !== 'sent') finish(delivery === 'failed' ? 'error' : 'interrupted');
    }
    function returnToComposer() {
      const chat = sender?.tab;
      const chatId = chat?.id;
      if (!switchedFromComposer || chatId === undefined || tabId === undefined || chatId === tabId) return;
      void chrome.tabs.get(tabId).then((page) => {
        if (page.active && page.windowId === chat?.windowId) return chrome.tabs.update(chatId, { active: true });
      }).catch(() => {});
    }

    // 编辑会话的转发逻辑网页 / VFS 共用：attach 后才发送 start，保证 ready 等消息不丢。
    function attachEditor(port: chrome.runtime.Port, source: string, url: string | undefined, mode: CaptureMode) {
      editor = port;
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        finish('interrupted');
      });
      port.onMessage.addListener((message) => {
        if (disconnected || completed) return;
        if (message.kind === 'saveToLibrary') {
          if (saving) return;
          if (!canSaveToLibrary || !isScreenshotPng(message.png)) {
            sendToEditor({ kind: 'libraryDismissed', ok: false });
            return;
          }
          void openLibrary(message.png);
        } else if (message.kind === 'cancelLibrarySave') {
          if (saving === 'activating') cancelDuringActivation = true;
          else if (saving === 'pending') sendToClient({ kind: 'cancelLibrarySave' });
        } else if (message.kind === 'download') {
          const { png, filename } = message;
          void (async () => {
            let saved: boolean | undefined;
            try {
              if (typeof png === 'string' && png.startsWith('data:image/png;base64,') &&
                  typeof filename === 'string' && filename.endsWith('.png') && !/[\\/]/.test(filename)) {
                saved = await saveDownload(png, filename);
              }
            } finally {
              if (!disconnected && !completed) sendToEditor({ kind: 'downloaded', ok: saved === true, cancelled: saved === false });
            }
          })().catch(() => { /* The editor displays the failed acknowledgment. */ });
        } else if (message.kind === 'apply') sendToClient({ kind: 'apply', original, result: message.result });
        else if (message.kind === 'ready') sendToClient({ kind: 'ready' });
        else if (message.kind === 'closed' || message.kind === 'error' || message.kind === 'interrupted') {
          finish(message.kind);
        }
      });
      sendToEditor({ kind: 'start', source, url, mode, canSaveToLibrary } satisfies OpenCaptureEditor);
    }

    function acceptVfsEditor(port: chrome.runtime.Port) {
      if (disconnected || completed) {
        disconnectScreenshotPort(port);
        return;
      }
      attachEditor(port, original, tabUrl, captureMode);
    }

    async function switchSaveTab(toChat: boolean) {
      const chat = sender?.tab;
      if (chat?.id === undefined || tabId === undefined) return false;
      try {
        const [composer, page] = await Promise.all([chrome.tabs.get(chat.id), chrome.tabs.get(tabId)]);
        if (disconnected || completed || page.windowId !== chat.windowId || composer.windowId !== chat.windowId
          || composer.url?.split('#')[0] !== sender?.url?.split('#')[0] || composer.pendingUrl || page.pendingUrl) return false;
        const [from, to] = toChat ? [page, composer] : [composer, page];
        if (!from.active || to.id === undefined) return false;
        await chrome.tabs.update(to.id, { active: true });
        return true;
      } catch {
        // 用户可能已经关闭或移动标签页。
        return false;
      }
    }

    async function dismissLibrary(ok: boolean) {
      saving = 'returning';
      if (switchedFromComposer) await switchSaveTab(false);
      saving = undefined;
      if (!completed && !disconnected) sendToEditor({ kind: 'libraryDismissed', ok });
    }

    async function openLibrary(png: string) {
      if (switchedFromComposer) {
        saving = 'activating';
        cancelDuringActivation = false;
        const activated = await switchSaveTab(true);
        if (disconnected || completed) return;
        if (!activated) {
          saving = undefined;
          sendToEditor({ kind: 'libraryDismissed', ok: false });
          return;
        }
        if (cancelDuringActivation) return dismissLibrary(true);
      }
      saving = 'pending';
      const delivery = postScreenshotMessage(client, {
        kind: 'saveToLibrary', png, ...(switchedFromComposer && { switchedFromComposer: true }),
      } satisfies CaptureUpdate);
      if (delivery === 'disconnected') release();
      else if (delivery === 'failed') await dismissLibrary(false);
    }

    async function start(windowId: number | undefined, mode: CaptureMode) {
      const targetTab = await captureTarget(sender, windowId);
      if (disconnected) return;
      const captureTabId = targetTab?.tab.id;
      if (!targetTab || captureTabId === undefined) return finish('unsupported');
      const tab = targetTab.tab;
      const vfsTarget = isVfsPageUrl(tab.url);
      const unavailable = screenshotModeUnavailable(mode, vfsTarget);
      if (unavailable) return finish('unsupported', unavailable);
      switchedFromComposer = targetTab.switchedFromComposer;
      if (activeCaptures.has(captureTabId)) return finish('busy');
      tabId = captureTabId;
      tabUrl = tab.url;
      captureMode = mode;
      activeCaptures.set(captureTabId, owner);
      preparing = true;
      const checkActivation = (active: { tabId: number; windowId: number }) => {
        if (active.windowId === tab.windowId && active.tabId !== captureTabId) pageChanged = true;
      };
      const invalidatePage = () => {
        pageChanged = true;
        if (!preparing) finish('interrupted');
      };
      const checkNavigation = (frame: chrome.webNavigation.WebNavigationFramedCallbackDetails) => {
        if (frame.tabId === captureTabId && frame.frameId === 0) invalidatePage();
      };
      const checkClose = (removedTabId: number) => {
        if (removedTabId === captureTabId) invalidatePage();
      };
      chrome.tabs.onActivated.addListener(checkActivation);
      chrome.tabs.onRemoved.addListener(checkClose);
      chrome.webNavigation.onCommitted.addListener(checkNavigation);
      stopWatchingPage = () => {
        chrome.tabs.onRemoved.removeListener(checkClose);
        chrome.webNavigation.onCommitted.removeListener(checkNavigation);
        stopWatchingPage = undefined;
      };
      try {
        if (switchedFromComposer) await chrome.tabs.update(captureTabId, { active: true });
        if (disconnected) return;
        // 扩展页（VFS）不在 webNavigation 的帧存储里，getFrame 恒为 null；其稳定性只用
        // tabs.get 校验（激活态 / 窗口 / URL），注入目标对 VFS 无意义（标注由页内宿主承接）。
        const frame = vfsTarget ? undefined : await chrome.webNavigation.getFrame({ tabId: captureTabId, frameId: 0 });
        if (!vfsTarget && (!frame || frame.url !== tab.url)) return finish('interrupted');
        const assertCurrent = async () => {
          controller.signal.throwIfAborted();
          const active = await chrome.tabs.get(captureTabId);
          controller.signal.throwIfAborted();
          const frameStable = vfsTarget ? true : await (async () => {
            const current = await chrome.webNavigation.getFrame({ tabId: captureTabId, frameId: 0 });
            return !!current && current.url === frame!.url && current.documentId === frame!.documentId;
          })();
          if (pageChanged || !active.active || active.windowId !== tab.windowId || active.url !== tab.url || !frameStable) {
            pageChanged = true;
            throw new Error('The webpage changed during capture');
          }
        };
        const documentId = frame?.documentId;
        const target = documentId ? { tabId: captureTabId, documentIds: [documentId] } : { tabId: captureTabId, frameIds: [0] };
        original = await capture({ ...tab, id: captureTabId }, mode, target, assertCurrent, controller.signal);
        if (disconnected) return;
        if (vfsTarget) {
          // 扩展页不可注入：先登记认领回调再通知页内宿主，宿主反向连接 EDIT_CAPTURE。
          pendingVfsEditors.set(captureTabId, acceptVfsEditor);
          try {
            await chrome.tabs.sendMessage(captureTabId, { kind: OPEN_VFS_CAPTURE_EDITOR } satisfies OpenVfsCaptureEditor);
          } catch {
            // 页内没有宿主（旧版本页面未刷新等）：按中断收尾，可重试。
            return finish('interrupted');
          }
          return;
        }
        await chrome.scripting.executeScript({ target, files: ['/content-scripts/screenshot.js'] });
        if (disconnected) return;
        await assertCurrent();
        const port = chrome.tabs.connect(captureTabId, documentId
          ? { name: EDIT_CAPTURE, documentId }
          : { name: EDIT_CAPTURE, frameId: 0 });
        attachEditor(port, original, tab.url, mode);
      } finally {
        chrome.tabs.onActivated.removeListener(checkActivation);
        preparing = false;
        if (disconnected) freeCapture();
      }
    }
    client.onMessage.addListener((message) => {
      if (completed || disconnected) return;
      if (message.kind === 'ping') {
        sendToClient({ kind: 'pong' });
      } else if (message.kind === 'libraryDismissed' && saving === 'pending') {
        void dismissLibrary(message.ok === true);
      } else if (message.kind === 'applied' && editor) {
        sendToEditor(message);
      } else if (message.kind === 'start' && !started) {
        started = true;
        canSaveToLibrary = message.canSaveToLibrary === true;
        const mode = message.mode === 'viewport' || message.mode === 'fullPage' ? message.mode : 'region';
        void start(typeof message.windowId === 'number' ? message.windowId : undefined, mode).catch(() => {
          finish(pageChanged ? 'interrupted' : 'error');
        });
      }
    });
  });
}
