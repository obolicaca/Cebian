// 页面交互的 background 侧编排：接收内容脚本 / 侧边栏消息，处理悬浮球的
// open/close toggle。仅 background 导入。
//
// toggle 的关键约束：`chrome.sidePanel.open()` 必须在用户手势的同一 tick 内同步调用，
// 否则 Chrome 会以「需要用户手势」拒绝。因此 open/close 的判定不能先 await（如
// getContexts），而是读一份**同步维护**的开启态集合 `openPanelWindows`：
//   - 侧边栏挂载 / 卸载时经 sidepanel_present / sidepanel_gone 上报，实时增删
//   - SW 启动时用 getContexts 兜底重建一次（应对 SW 重启丢失内存态）
//   - 打开后再异步 getContexts 对账（关闭分支不对账，否则会把尚未真正关闭
//     的面板重新观测成「开着」而回填；关闭的最终纠正交给侧边栏关闭前上报的 sidepanel_gone）

import { browser, type Browser } from 'wxt/browser';
import { resolveSearchEnginesConfig, searchEnginesConfig } from '@/lib/persistence/storage';
import { buildSearchUrl, enabledSearchEngines } from '@/lib/search/engines';
import { safePageUrl } from '@/lib/agent/conversation-pages';
import { saveSnippetFavorite } from '@/lib/library/favorites';
import { isVfsPageUrl, vfsFileName, vfsFileUrl, vfsPathFromUrl } from '@/lib/persistence/vfs-paths';
import type { QuoteSource } from '@/lib/agent/quote-tokens';
import {
  isPageActionMessage,
  isPageActionRequest,
  CLOSE_SIDEPANEL_KIND,
  CHECK_SIDEPANEL_KIND,
  OPEN_SIDEPANEL_SESSION_KIND,
  PAGE_ACTION_PORT,
  PAGE_ACTION_MODEL_ACCESS_DENIED,
  PAGE_QUOTE_KEY_PREFIX,
  type PageActionId,
  type PageActionRequest,
  type PageActionStreamMessage,
  type PageActionOutcome,
  type PageSearchSource,
  type VfsSelectionSource,
} from './types';

/**
 * 执行一次划词动作的流式 LLM 调用。由 background 注入（它耦合 resolveProviderApiKey 等
 * background 专属逻辑，lib 不反向 import entrypoints）。成功时 resolve，失败时 throw。
 */
export type PageActionStreamRunner = (
  request: PageActionRequest,
  handlers: { onTranslationModel?: (name: string) => void; onDelta: (delta: string) => void; onSources?: (sources: PageSearchSource[]) => void; signal: AbortSignal; sender?: Browser.runtime.MessageSender; pageUrl?: string },
) => Promise<PageActionOutcome>;

/** setupPageActions 需要的 background 侧回调（均由 background 注入）。 */
export interface PageActionHandlers {
  runStream: PageActionStreamRunner;
  isChatBusy: (sessionId: string) => boolean;
  /** 把一次划词交互固化成会话，返回会话 ID。 */
  materializeHandoff: (
    req: { actionId: PageActionId; text: string; result: string },
  ) => Promise<string>;
  /** 内容脚本挂载时回报当前抑制态（应对录制中途导航 / 晚挂载错过 on 广播）。 */
  onContentPresent: (tabId: number) => void;
}

/** 当前侧边栏处于打开状态的窗口 id 集合（同步维护，供 toggle 即时决策）。 */
const openPanelWindows = new Set<number>();
const deliveredQuotes = new Set<string>();
const pendingQuotes = new Map<string, Promise<boolean>>();
const pendingSelectionOwners = new Set<string>();

function selectionOwner(sender?: Browser.runtime.MessageSender): string | undefined {
  if (sender?.id !== browser.runtime.id) return undefined;
  // 同一文档内 hash 路由（VFS 换文件）不换归属：剥掉 hash 后按文档身份认定。
  const url = (sender.url ?? '').split('#', 1)[0];
  const fromSidebar = url.split(/[?#]/, 1)[0] === browser.runtime.getURL('/sidepanel.html');
  // 本扩展 VFS 预览页与网页 / 侧边栏同权：划词对话 / 续聊的会话归属都认它。
  const fromVfs = isVfsPageUrl(url);
  if (!fromSidebar && !fromVfs && (sender.tab?.id === undefined || !/^(https?|file):/i.test(url))) return undefined;
  return sender.documentId ?? JSON.stringify([sender.tab?.id, sender.frameId, url]);
}

/**
 * VFS 页文件路径解析：页内 hash 路由不更新 `sender.url`（Chrome 只记文档加载地址），
 * 发送方显式携带的 `pageUrl` 才是当前文件。只认本扩展自身上下文（网页内容脚本
 * 伪造不了扩展 id）且声明地址确为 VFS 页；缺省回落 `sender.url`。
 */
function vfsMessagePagePath(
  pageUrl: string | undefined,
  sender: Browser.runtime.MessageSender | undefined,
): string | undefined {
  if (sender?.id !== browser.runtime.id) return undefined;
  if (pageUrl !== undefined) return isVfsPageUrl(pageUrl) ? vfsPathFromUrl(pageUrl) : undefined;
  return vfsPathFromUrl(sender.url ?? '');
}

/**
 * VFS 引用来源准入：消息带 source 时只认「本扩展 VFS 文件页 + 路径与页面 hash 一致」，
 * 防止网页内容脚本伪造文件路径。校验通过返回引用胶囊的 source，否则 undefined。
 */
function vfsQuoteSource(
  source: VfsSelectionSource | undefined,
  sender: Browser.runtime.MessageSender | undefined,
  pageUrl?: string,
): QuoteSource | undefined {
  if (!source) return undefined;
  const pagePath = vfsMessagePagePath(pageUrl, sender);
  if (pagePath === undefined || pagePath !== source.path) return undefined;
  const url = vfsFileUrl(pagePath);
  return url ? { title: source.title, url } : undefined;
}

const selectionOwnerKey = (sessionId: string) => `cebian.selectionOwner.${sessionId}`;

/** Bind a popup session to its originating extension document across worker restarts. */
export async function claimSelectionSession(
  sessionId: string,
  sender: Browser.runtime.MessageSender | undefined,
  canCreate: () => Promise<boolean>,
): Promise<void> {
  const owner = selectionOwner(sender);
  if (!owner || pendingSelectionOwners.has(sessionId)) throw new Error('Invalid selection chat source');
  const key = selectionOwnerKey(sessionId);
  pendingSelectionOwners.add(sessionId);
  try {
    const stored = (await browser.storage.session.get(key))[key];
    if (stored === owner) return;
    if (stored !== undefined || !await canCreate()) throw new Error('Invalid selection chat session');
    await browser.storage.session.set({ [key]: owner });
  } finally {
    pendingSelectionOwners.delete(sessionId);
  }
}

async function openPageTab(url: string, windowId?: number): Promise<number> {
  // Vivaldi 的 tabs.create 可能忽略网址，显式导航到目标页。
  const tab = await browser.tabs.create({ url: 'about:blank', windowId });
  if (tab.id === undefined) throw new Error('No tab available for the page action');
  try {
    await browser.tabs.update(tab.id, { url });
    return tab.id;
  } catch (error) {
    void browser.tabs.remove(tab.id).catch(() => {});
    throw error;
  }
}

async function quoteChatTab(windowId: number, sourceTabId?: number, splitViewId?: number): Promise<number | undefined> {
  const chatUrl = browser.runtime.getURL('/sidepanel.html');
  const tabs = await browser.tabs.query({ windowId });
  const chats = tabs.filter((tab) => tab.id !== undefined &&
    (tab.pendingUrl ?? tab.url)?.split(/[?#]/, 1)[0] === chatUrl &&
    (splitViewId === undefined || tab.splitViewId === splitViewId));
  return (chats.find((tab) => sourceTabId !== undefined && tab.openerTabId === sourceTabId) ?? chats[0])?.id;
}

async function sidePanelIsReady(windowId: number, waitForMount: boolean): Promise<boolean> {
  const deadline = Date.now() + (waitForMount ? 2000 : 0);
  do {
    const ready = await browser.runtime.sendMessage({ kind: CHECK_SIDEPANEL_KIND, windowId }).catch(() => false);
    if (ready === true) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 125));
  } while (Date.now() < deadline);
  return false;
}

async function resolveQuoteDestination(tab: Browser.tabs.Tab): Promise<string> {
  const { windowId, splitViewId } = tab;
  // Split View already has a chat tab next to the selected text.
  if (typeof splitViewId === 'number' && splitViewId >= 0) {
    const chatId = await quoteChatTab(windowId, tab.id, splitViewId);
    if (chatId !== undefined) return 'tab.' + chatId;
  }

  if (await openReadySidePanel(windowId)) return String(windowId);

  const chatId = await quoteChatTab(windowId, tab.id);
  if (chatId !== undefined) {
    await browser.tabs.update(chatId, { active: true });
    return 'tab.' + chatId;
  }
  return 'tab.' + await openPageTab(browser.runtime.getURL('/sidepanel.html'), windowId);
}

export async function openReadySidePanel(windowId: number): Promise<boolean> {
  let opened = false;
  try {
    await chrome.sidePanel.open({ windowId });
    opened = true;
  } catch {}
  return sidePanelIsReady(windowId, opened);
}

async function openHandoff(windowId: number, session: () => string | Promise<string>): Promise<true | string | false> {
  let sessionId: string | undefined;
  try {
    const opening = openReadySidePanel(windowId);
    sessionId = await session();
    const ready = await opening;
    if (ready) {
      const delivered = await browser.runtime.sendMessage({
        kind: OPEN_SIDEPANEL_SESSION_KIND, windowId, sessionId,
      }).catch(() => false);
      if (delivered === true) return true;
    }
    const url = new URL(browser.runtime.getURL('/sidepanel.html'));
    url.searchParams.set('session', sessionId);
    await openPageTab(url.href, windowId);
    return true;
  } catch (error) {
    console.warn('[page-actions] continue in sidebar failed:', error);
    return sessionId ?? false;
  }
}

/** 用 getContexts 重建开启态集合。best-effort：失败仅告警不抛。 */
async function refreshOpenPanels(): Promise<void> {
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['SIDE_PANEL' as chrome.runtime.ContextType],
    });
    openPanelWindows.clear();
    for (const ctx of contexts) {
      if (typeof ctx.windowId === 'number' && ctx.windowId >= 0) {
        openPanelWindows.add(ctx.windowId);
      }
    }
  } catch (err) {
    console.warn('[page-actions] refreshOpenPanels failed:', err);
  }
}

/** toggle 指定窗口的侧边栏：开着→令其自关；没开→打开。判定与 sidePanel.open 全程
 *  同步，保住内容脚本点击传来的用户手势。 */
function toggleSidePanel(windowId: number): void {
  if (openPanelWindows.has(windowId)) {
    // 关闭：乐观置为关闭并令面板自关。不在此立即 getContexts 对账——此刻面板尚未
    // 真正关闭，getContexts 会把它重新观测为「开着」而回填，反而制造污染；最终纠正
    // 交给侧边栏关闭前上报的 sidepanel_gone。
    openPanelWindows.delete(windowId);
    void browser.runtime
      .sendMessage({ kind: CLOSE_SIDEPANEL_KIND, windowId })
      .catch(() => {});
  } else {
    if (!chrome.sidePanel?.open) return;
    openPanelWindows.add(windowId);
    chrome.sidePanel.open({ windowId }).catch((err) => {
      openPanelWindows.delete(windowId);
      console.warn('[page-actions] sidePanel.open failed:', err);
    });
    // 打开后对账安全：getContexts 会稳定观测到已打开的面板。
    void refreshOpenPanels();
  }
}

/** 处理一条划词动作流式端口：收到请求后跑注入的 runner，chunk / done / error 经同端口
 *  回传；端口断开（用户关卡 / 换选区）即 abort。 */
function handlePageActionPort(
  port: Browser.runtime.Port,
  runStream: PageActionStreamRunner,
): void {
  const controller = new AbortController();
  let started = false;
  const post = (m: PageActionStreamMessage) => {
    try {
      port.postMessage(m);
    } catch {
      // 端口已断，忽略
    }
  };
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener((msg: unknown) => {
    // 每个端口只服务一次请求。
    if (started || !isPageActionRequest(msg)) return;
    started = true;
    runStream(msg, {
      signal: controller.signal,
      sender: port.sender,
      pageUrl: msg.pageUrl,
      onTranslationModel: name => post({ type: 'translationModel', name }),
      onDelta: (delta) => post({ type: 'chunk', delta }),
      onSources: (sources) => post({ type: 'sources', sources }),
    })
      .then((outcome) => {
        // 显式分支而不是展开 outcome：done 的三种结局是互斥联合，展开会丢掉这个约束。
        if (outcome.transformed !== undefined) {
          post({ type: 'done', transformed: outcome.transformed });
        } else if (outcome.transformError !== undefined) {
          post({ type: 'done', transformError: outcome.transformError });
        } else {
          post({ type: 'done' });
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        console.warn('[page-actions] stream failed:', err);
        const message = err?.message ?? String(err);
        const accessDenied = /\bproduct is not activated\b|\bdoes not exist or you do not have access to it\b/i.test(message);
        post({ type: 'error', message: accessDenied ? PAGE_ACTION_MODEL_ACCESS_DENIED : message });
      })
      .finally(() => {
        try {
          port.disconnect();
        } catch {
          // 已断开，忽略
        }
      });
  });
}

/** 防重复注册的一次性守卫（setupPageActions 应每个 background 上下文只调一次）。 */
let pageActionsSetup = false;

/** 注册页面交互的 runtime 消息处理器。在 background 启动时调用一次。
 *  `runStream` 由 background 注入（见 PageActionStreamRunner）。 */
export function setupPageActions(handlers: PageActionHandlers): void {
  if (pageActionsSetup) return;
  pageActionsSetup = true;
  // A suspended MV3 worker cannot reliably run setTimeout. Only temporary
  // vocabulary drafts receive expiry alarms, never ordinary selection quotes.
  chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name.startsWith(PAGE_QUOTE_KEY_PREFIX)) void chrome.storage.session.remove(name);
  });
  void refreshOpenPanels();
  browser.runtime.onConnect.addListener((port) => {
    if (port.name === PAGE_ACTION_PORT) handlePageActionPort(port, handlers.runStream);
  });
  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!isPageActionMessage(msg)) return;
    switch (msg.type) {
      case 'open_search_engine':
        return searchEnginesConfig.getValue().then(async (config) => {
          const [engine] = enabledSearchEngines(resolveSearchEnginesConfig(config));
          if (!engine) return 'disabled';
          const url = buildSearchUrl(engine.urlTemplate, msg.text.trim());
          const windowId = sender.tab?.windowId;
          await openPageTab(url, windowId !== undefined && windowId >= 0 ? windowId : undefined);
          return 'opened';
        }).catch(() => 'failed');
      case 'continue_selection_chat':
      case 'continue_in_sidepanel': {
        const owner = selectionOwner(sender);
        if (!owner || !sender.tab || sender.tab.windowId < 0) return Promise.resolve(false);
        if (msg.type === 'continue_selection_chat' && handlers.isChatBusy(msg.sessionId)) return Promise.resolve(false);
        return openHandoff(sender.tab.windowId, async () => {
          if (msg.type === 'continue_selection_chat') {
            const key = selectionOwnerKey(msg.sessionId);
            if ((await browser.storage.session.get(key))[key] !== owner || handlers.isChatBusy(msg.sessionId)) {
              throw new Error('Invalid selection chat session');
            }
            return msg.sessionId;
          }
          const sessionId = await handlers.materializeHandoff(msg);
          await claimSelectionSession(sessionId, sender, async () => true);
          return sessionId;
        });
      }
      case 'quote_selection': {
        if (!sender.tab || sender.tab.windowId < 0) return Promise.resolve(false);
        const requestKey = sender.tab.windowId + '.' + msg.requestId;
        if (deliveredQuotes.has(requestKey)) return Promise.resolve(true);
        const pending = pendingQuotes.get(requestKey);
        if (pending) return pending;
        const delivery = resolveQuoteDestination(sender.tab).then(async (destination) => {
          const key = PAGE_QUOTE_KEY_PREFIX + destination + '.' + Date.now() + '.' + msg.requestId;
          const quoteSource = vfsQuoteSource(msg.source, sender, msg.pageUrl);
          if (msg.editable) {
            const expires = Date.now() + 30_000;
            await chrome.alarms.create(key, { when: expires });
            await chrome.storage.session.set({ [key]: { draft: msg.text, expires, ...(quoteSource && { source: quoteSource }) } });
          } else {
            await chrome.storage.session.set({ [key]: quoteSource ? { text: msg.text, source: quoteSource } : msg.text });
          }
          deliveredQuotes.add(requestKey);
          setTimeout(() => deliveredQuotes.delete(requestKey), 60_000);
          return true;
        }).catch((err) => {
          console.warn('[page-quotes] could not deliver selection:', err);
          return false;
        }).finally(() => pendingQuotes.delete(requestKey));
        pendingQuotes.set(requestKey, delivery);
        return delivery;
      }
      case 'favorite_selection': {
        const url = sender.url ?? sender.tab?.url;
        // VFS 页划词收藏：sender 必须是本扩展 VFS 文件页，路径与页面 hash 一致；存 vfs 来源。
        if (msg.vfsPath !== undefined) {
          const pagePath = vfsMessagePagePath(msg.pageUrl, sender);
          if (sender.tab?.id == null || pagePath === undefined || pagePath !== msg.vfsPath) {
            sendResponse(false);
            return;
          }
          const title = msg.title.trim() || vfsFileName(pagePath);
          void saveSnippetFavorite({ text: msg.text, markdown: msg.markdown, source: { kind: 'vfs', path: pagePath, title } })
            .then(() => sendResponse(true), error => {
              console.warn('[library] VFS snippet save failed', error instanceof Error ? error.name : 'Unknown error');
              sendResponse(false);
            });
          return true;
        }
        if (sender.tab?.id == null || typeof url !== 'string' || !safePageUrl(url)) {
          sendResponse(false);
          return;
        }
        const title = msg.title.trim() || (url === sender.tab.url ? sender.tab.title?.trim() : '') || new URL(url).hostname;
        void saveSnippetFavorite({ text: msg.text, markdown: msg.markdown, source: { kind: 'web', url, title } })
          .then(() => sendResponse(true), error => {
            console.warn('[library] Webpage snippet save failed', error instanceof Error ? error.name : 'Unknown error');
            sendResponse(false);
          });
        return true;
      }
      case 'toggle_sidepanel': {
        const windowId = sender.tab?.windowId;
        if (typeof windowId === 'number' && windowId >= 0) toggleSidePanel(windowId);
        break;
      }
      case 'sidepanel_present':
        openPanelWindows.add(msg.windowId);
        break;
      case 'sidepanel_gone':
        openPanelWindows.delete(msg.windowId);
        break;
      case 'present': {
        const tabId = sender.tab?.id;
        if (typeof tabId === 'number') handlers.onContentPresent(tabId);
        break;
      }
    }
    // 不发送异步响应
    return undefined;
  });
}
