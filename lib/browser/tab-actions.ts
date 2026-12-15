/**
 * Chrome extension API wrappers for agent tools.
 * Provides tab ID resolution, script execution with frame support,
 * and navigation waiting.
 */

// ─── Tab ID resolution ───

/**
 * Get the active tab's ID in the current window.
 * Throws if no active tab is found.
 */
export async function getActiveTabId(): Promise<number> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab?.id) throw new Error('No active tab found.');
  return tab.id;
}

async function openExtensionTab(url: string, options: Pick<chrome.tabs.CreateProperties, 'windowId' | 'openerTabId'>): Promise<number> {
  // Vivaldi can discard an extension URL supplied during tab creation.
  const tab = await chrome.tabs.create({ ...options, active: false });
  if (tab.id === undefined) throw new Error('Extension tab unavailable');
  try {
    await chrome.tabs.update(tab.id, { url, active: true });
    return tab.id;
  } catch (error) {
    await chrome.tabs.remove(tab.id).catch(() => undefined);
    throw error;
  }
}

/** Some Chromium variants allocate the tab but discard its URL. Reuse that tab. */
export async function createWebTab(options: chrome.tabs.CreateProperties & { url: string }) {
  const tab = await chrome.tabs.create(options);
  if (tab.id !== undefined && !tab.pendingUrl && (!tab.url || tab.url === 'about:blank')) {
    return await chrome.tabs.update(tab.id, { url: options.url }) ?? tab;
  }
  return tab;
}

// ─── Script execution wrappers ───

/**
 * Execute a function with serialized arguments in the active tab (or a specific frame).
 */
export async function executeInTabWithArgs<TArgs extends any[], T>(
  tabId: number,
  func: (...args: TArgs) => T,
  args: TArgs,
  frameId?: number,
  documentId?: string,
): Promise<T> {
  const target = documentId ? { tabId, documentIds: [documentId] }
    : frameId != null ? { tabId, frameIds: [frameId] } : { tabId };

  const results = await chrome.scripting.executeScript({ target, func, args } as any);
  if (documentId && !results?.length) throw new Error('The approved document is no longer available.');
  return results?.[0]?.result as T;
}

/** 审批后的注入必须使用 browser 提供的 documentId。 */
export function requireDocumentId(documentId?: string): string {
  if (!documentId) throw new Error('The approved document cannot be bound on this browser.');
  return documentId;
}

export const PAGE_EVAL_BLOCKED = '__cebian_csp_blocked__';

export function runPageCode(code: string, cspSentinel: string) {
  let run: () => Promise<unknown>;
  try {
    run = new Function(`return (async () => { ${code} })()`) as typeof run;
  } catch (error) {
    if (error instanceof Error && /unsafe-eval|Content Security Policy|TrustedScript|blocked by CSP/i.test(error.message)) {
      return cspSentinel;
    }
    throw error;
  }
  return run();
}

// ─── Navigation waiting ───

/**
 * Wait for a tab navigation to complete using chrome.tabs.onUpdated.
 * In-page scripts are destroyed on navigation, so this must run in extension context.
 */
export function waitForNavigation(tabId: number, timeout: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const settle = (fn: (v: any) => void, value: any) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      fn(value);
    };

    const timer = setTimeout(() => {
      settle(reject, new Error(`Navigation timeout: ${timeout}ms`));
    }, timeout);
    const listener = (updatedTabId: number, info: chrome.tabs.OnUpdatedInfo, _tab: chrome.tabs.Tab) => {
      if (updatedTabId === tabId && info.status === 'complete') {
        settle(resolve, 'Navigation complete');
      }
    };
    chrome.tabs.onUpdated.addListener(listener);

    // Catch-up: navigation may have completed before listener was attached
    chrome.tabs.get(tabId).then(tab => {
      if (tab.status === 'complete') {
        settle(resolve, 'Navigation complete');
      }
    }, error => settle(reject, error));
  });
}

/** `navigateAndWait` 里「先见到 loading 再认 complete」的宽限：过了还没见到就接受下一个 complete。 */
const NAVIGATE_LOADING_GRACE_MS = 2_000;

/**
 * 把已有标签页导航到目标网址或重新加载，等待本次导航完成。
 *
 * 与 `waitForNavigation` 的区别：那边的 catch-up 分支会把上一页遗留的 `complete` 当成
 * 本次完成——对停在旧结果页上的复用 tab 来说，`tabs.update` 返回时状态还是旧页的
 * `complete`，立刻返回就会读到上一次的内容。这里先挂监听再发起导航，并要求先观察到
 * 本次 `loading`（或 url 变化）才接受 `complete`；万一浏览器把事件合并了，宽限期后退回
 * 接受下一个 `complete`（或此刻已是 complete）。tab 被关掉 / 超时都 reject。
 */
export function navigateAndWait(
  tabId: number,
  target: string | { reload: true; properties?: chrome.tabs.ReloadProperties; signal?: AbortSignal },
  timeout: number,
  acceptsTab: (tab: chrome.tabs.Tab) => boolean = () => true,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const signal = typeof target === 'string' ? undefined : target.signal;
    signal?.throwIfAborted();
    let settled = false;
    let sawLoading = false;
    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (typeof target !== 'string') chrome.webNavigation.onErrorOccurred.removeListener(onError);
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      clearTimeout(grace);
    };
    const settle = (fn: (v: any) => void, value: any) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };

    const timer = setTimeout(() => settle(reject, new Error(`Navigation timeout: ${timeout}ms`)), timeout);
    // 刷新前后的 URL 相同，旧页面的 complete 即使过了宽限期也不能证明刷新完成。
    const grace = typeof target === 'string' ? setTimeout(() => {
      if (sawLoading) return;
      sawLoading = true;
      chrome.tabs.get(tabId).then(
        (tab) => { if (tab.status === 'complete' && acceptsTab(tab)) settle(resolve, undefined); },
        (e) => settle(reject, e),
      );
    }, NAVIGATE_LOADING_GRACE_MS) : undefined;
    const onUpdated = (updatedTabId: number, info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
      if (updatedTabId !== tabId) return;
      if (info.status === 'loading' || info.url !== undefined) sawLoading = true;
      if ((info.status ?? tab.status) === 'complete' && sawLoading && acceptsTab(tab)) settle(resolve, undefined);
    };
    const onRemoved = (removedTabId: number) => {
      if (removedTabId === tabId) settle(reject, new Error('Tab was closed during navigation'));
    };
    const onAbort = () => settle(reject, signal?.reason);
    const onError = (event: chrome.webNavigation.WebNavigationFramedErrorCallbackDetails) => {
      if (event.tabId === tabId && event.frameId === 0) settle(reject, new Error(`Reload failed: ${event.error}`));
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    if (typeof target === 'string') {
      chrome.tabs.update(tabId, { url: target }).catch((e) => settle(reject, e));
    } else {
      chrome.webNavigation.onErrorOccurred.addListener(onError);
      signal?.addEventListener('abort', onAbort);
      try {
        const request = target.properties === undefined
          ? chrome.tabs.reload(tabId) : chrome.tabs.reload(tabId, target.properties);
        request.catch(error => settle(reject, error));
      } catch (error) {
        // Chrome 对非法参数会同步抛错，也要释放监听器。
        settle(reject, error);
      }
    }
  });
}

// ─── Page injectability ───

import { RESTRICTED_URL_PREFIXES } from '@/lib/recorder/constants';

/**
 * Whether a content script can be programmatically injected into a page.
 *
 * Pages served from `chrome://`, `chrome-extension://`, `edge://`, `about:`,
 * and the Chrome Web Store reject `chrome.scripting.executeScript`. The
 * recorder uses this to silently skip interaction/mutation capture on those
 * pages while still recording tab/navigation events.
 *
 * Returns `false` for `undefined` / empty / non-`http(s)` URLs as a
 * conservative default — anything we don't recognize as a normal web page
 * is treated as restricted.
 */
export function isInjectablePage(url: string | undefined): boolean {
  if (!url) return false;
  for (const prefix of RESTRICTED_URL_PREFIXES) {
    if (url.startsWith(prefix)) return false;
  }
  // Must be http(s); file://, ws://, data:, blob:, javascript: etc. are
  // either non-injectable or don't make sense for a user-action recorder.
  return url.startsWith('http://') || url.startsWith('https://');
}

export { openExtensionTab };
