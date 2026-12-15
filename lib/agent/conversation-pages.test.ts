import { describe, expect, it } from 'vitest';
import { approvalPage, livePageStatuses, rankConversationPages, type ConversationPage } from './conversation-pages';

function page(tabId: number, started: number, status: ConversationPage['status']): ConversationPage {
  return { tabId, started, status, title: String(tabId), url: `https://example.com/${tabId}`, operation: 'read_page', callId: String(tabId) };
}

describe('conversation page priority on expansion', () => {
  it('shows an approval before the first tool runs and skips a prior URL of the same tab', () => {
    const old = page(1, 40, 'done');
    const target = approvalPage({ id: 1, url: 'https://example.com/new', title: 'New' });
    expect(target).toMatchObject({ tabId: 1, url: 'https://example.com/new' });
    const live = { sessionId: 'a', status: 'approval' as const, waitingTab: 1, tabs: [] };
    expect([...livePageStatuses([old, target!], live, target)]).toEqual([[target, 'approval']]);
    expect(approvalPage({ id: 1, url: 'chrome://settings' })).toBeUndefined();
  });
  it('matches one row per live tab, honoring rebound targets and prioritizing approval', () => {
    const old = page(1, 40, 'active');
    const other = { ...page(2, 50, 'referenced'), url: old.url };
    const rebound = { ...page(3, 10, 'done'), boundTabId: 4 };
    const ranked = [old, other, rebound];
    const live = { sessionId: 'a', status: 'approval' as const, waitingTab: 4, tabs: [2, 3, 4] };
    expect([...livePageStatuses(ranked, live)]).toEqual([[rebound, 'approval'], [other, 'running']]);
    expect(livePageStatuses(ranked, undefined).size).toBe(0);
  });
  const pages = [page(1, 10, 'active'), page(2, 50, 'done'), page(3, 20, 'done'), page(4, 30, 'active')];

  it('puts concurrent active pages first and sorts each group by recent activity', () => {
    expect(rankConversationPages(pages, true).map(p => p.tabId)).toEqual([4, 1, 2, 3]);
    expect(pages.map(p => p.tabId)).toEqual([1, 2, 3, 4]);
  });

  it('sorts by activity alone after the run stops', () => {
    expect(rankConversationPages(pages, false).map(p => p.tabId)).toEqual([2, 4, 3, 1]);
  });

  it('puts the last added page first when only untimed references are available', () => {
    const refs = [page(1, 0, 'referenced'), page(2, 0, 'referenced')];
    expect(rankConversationPages(refs, false).map(p => p.tabId)).toEqual([2, 1]);
  });
});
