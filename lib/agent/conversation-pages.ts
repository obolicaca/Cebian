import type { LiveTask, TaskStatus } from './task-activity';
import { findTabReferences, splitTabReferenceContext } from './tab-references';

export interface ConversationPage {
  tabId: number;
  boundTabId?: number;
  url: string;
  title: string;
  icon?: string;
  operation: string;
  callId: string;
  started: number;
  status: 'active' | 'done' | 'failed' | 'referenced';
}

export function pageKey(page: Pick<ConversationPage, 'tabId' | 'url'>) {
  return `${page.tabId}:${page.url}`;
}

/** At equal timestamps (including draft references), prefer the page added last. */
export function rankConversationPages(pages: readonly ConversationPage[], running: boolean) {
  return pages.toReversed().sort((a, b) => {
    if (running && (a.status === 'active') !== (b.status === 'active')) {
      return a.status === 'active' ? -1 : 1;
    }
    return b.started - a.started;
  });
}

export function approvalPage(tab: Pick<chrome.tabs.Tab, 'id' | 'url' | 'pendingUrl' | 'title' | 'favIconUrl'>): ConversationPage | undefined {
  const url = tab.pendingUrl || tab.url;
  if (tab.id === undefined || !safePageUrl(url)) return;
  return { tabId: tab.id, url, title: tab.title || new URL(url).hostname,
    icon: safePageUrl(tab.favIconUrl) ? tab.favIconUrl : undefined,
    operation: 'reference', status: 'referenced', started: 0, callId: '' };
}

/** 待处理网页优先，同一标签的多条导航记录只选排名最前的一条。 */
export function livePageStatuses(ranked: ConversationPage[], task?: LiveTask, target?: ConversationPage) {
  const statuses = new Map<ConversationPage, TaskStatus>();
  if (!task) return statuses;
  const remaining = new Set(task.tabs);
  const waiting = ranked.find(page => (page.boundTabId ?? page.tabId) === task.waitingTab &&
    (!target || target.url === page.url));
  if (waiting) {
    statuses.set(waiting, task.status);
    remaining.delete(waiting.boundTabId ?? waiting.tabId);
  }
  for (const page of ranked) {
    if (remaining.delete(page.boundTabId ?? page.tabId)) statuses.set(page, 'running');
  }
  return statuses;
}

export function safePageUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
}

export function referencedPages(text: string): ConversationPage[] {
  return findTabReferences(splitTabReferenceContext(text).request).flatMap(({ ref }) =>
    safePageUrl(ref.url) ? [{ tabId: ref.tabId, title: ref.title, url: ref.url, operation: 'reference',
      callId: ref.id, started: 0, status: 'referenced' as const }] : []);
}

/** 与当前浏览器标签页解绑的历史网页占位 ID（对应 chrome.tabs.TAB_ID_NONE）。 */
export const UNBOUND_TAB_ID = -1;

export function mergePageHistory(local: ConversationPage[], incoming: ConversationPage[]): ConversationPage[] {
  const merged = new Map(local.map(page => [pageKey(page), page]));
  // 记录每个 URL 在本地的最新条目键：当备份带来解绑记录（tabId < 0）时，
  // 若同浏览器本地已存在相同 URL，归并到该条并保留本地 tabId / boundTabId，避免重复行。
  const localByUrl = new Map<string, string>();
  for (const page of local) {
    const prevKey = localByUrl.get(page.url);
    const prev = prevKey ? merged.get(prevKey) : undefined;
    if (!prev || page.started >= prev.started) localByUrl.set(page.url, pageKey(page));
  }
  for (const page of incoming) {
    const matchedLocalKey = page.tabId < 0 ? localByUrl.get(page.url) : undefined;
    const key = matchedLocalKey ?? pageKey(page);
    const previous = merged.get(key);
    if (!previous) {
      merged.set(key, page);
      if (page.tabId >= 0) localByUrl.set(page.url, key);
    } else if (previous.started < page.started) {
      merged.set(
        key,
        matchedLocalKey
          ? { ...previous, ...page, tabId: previous.tabId, ...(previous.boundTabId !== undefined && { boundTabId: previous.boundTabId }) }
          : { ...previous, ...page },
      );
    }
  }
  return [...merged.values()];
}

/**
 * 清洗单条会话网页记录用于跨环境备份 / 恢复：
 * - 剥离本机重绑定的 `boundTabId`；
 * - 将 `tabId` 统一置为 `UNBOUND_TAB_ID`（-1），避免旧浏览器标签 ID 在新环境撞号；
 * - 将进行中的 `active` 降级为 `failed`；
 * - 同一会话内同 URL 去重，保留最近活跃（`started` 最大，相等时非 `referenced` 优先）的一条。
 */
function deduplicatePortablePages(pages: ConversationPage[]): ConversationPage[] {
  const byUrl = new Map<string, ConversationPage>();
  for (const page of pages) {
    const portable: ConversationPage = {
      tabId: UNBOUND_TAB_ID,
      url: page.url,
      title: page.title,
      ...(page.icon && { icon: page.icon }),
      started: page.started,
      operation: page.operation,
      callId: page.callId,
      status: page.status === 'active' ? 'failed' : page.status,
    };
    const prev = byUrl.get(portable.url);
    if (
      !prev ||
      portable.started > prev.started ||
      (portable.started === prev.started && prev.status === 'referenced' && portable.status !== 'referenced')
    ) {
      byUrl.set(portable.url, portable);
    }
  }
  return [...byUrl.values()];
}

/** 导出备份时清洗会话的网页记录，剥离本机标签页 ID 与进行中状态。 */
export function sanitizePagesForBackup(pages: readonly ConversationPage[]): ConversationPage[] {
  return deduplicatePortablePages(
    pages.filter((p) => safePageUrl(p.url)).map((p) => ({
      ...p,
      icon: safePageUrl(p.icon) ? p.icon : undefined,
    })),
  );
}

export function restorePages(raw: unknown): ConversationPage[] {
  if (!Array.isArray(raw)) return [];
  const valid = raw.flatMap((p) =>
    p &&
    safePageUrl(p.url) &&
    Number.isSafeInteger(p.tabId) &&
    typeof p.title === 'string' &&
    Number.isFinite(p.started) &&
    typeof p.operation === 'string' &&
    typeof p.callId === 'string' &&
    ['done', 'active', 'referenced', 'failed'].includes(p.status)
      ? [{
          tabId: UNBOUND_TAB_ID,
          url: p.url,
          title: p.title,
          ...(safePageUrl(p.icon) && { icon: p.icon }),
          started: p.started,
          operation: p.operation,
          callId: p.callId,
          status: p.status === 'active' ? ('failed' as const) : (p.status as ConversationPage['status']),
        }]
      : [],
  );
  return deduplicatePortablePages(valid);
}
