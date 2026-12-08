import { describe, expect, it } from 'vitest';
import { rankConversationPages, type ConversationPage } from './conversation-pages';

function page(tabId: number, started: number, status: ConversationPage['status']): ConversationPage {
  return { tabId, started, status, title: String(tabId), url: `https://example.com/${tabId}`, operation: 'read_page', callId: String(tabId) };
}

describe('conversation page priority on expansion', () => {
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
