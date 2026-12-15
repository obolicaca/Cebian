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

export function mergePageHistory(local: ConversationPage[], incoming: ConversationPage[]): ConversationPage[] {
  const merged = new Map(local.map(page => [pageKey(page), page]));
  for (const page of incoming) {
    const key = pageKey(page);
    const previous = merged.get(key);
    if (!previous || previous.started < page.started) merged.set(key, { ...previous, ...page });
  }
  return [...merged.values()];
}

export function restorePages(raw: unknown): ConversationPage[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(p => p && safePageUrl(p.url) && Number.isSafeInteger(p.tabId) && typeof p.title === 'string'
    && Number.isFinite(p.started) && typeof p.operation === 'string' && typeof p.callId === 'string'
    && ['done','active','referenced','failed'].includes(p.status)
    ? [{ tabId: p.tabId, ...(Number.isSafeInteger(p.boundTabId) && { boundTabId: p.boundTabId }), url: p.url, title: p.title, ...(safePageUrl(p.icon) && { icon: p.icon }), started: p.started, operation: p.operation,
      callId: p.callId, status: p.status === 'active' ? 'failed' : p.status }] : []);
}
