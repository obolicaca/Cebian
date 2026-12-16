import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { resolveBall } from '@/lib/page-actions/ball';
import { organize } from './group';

vi.mock('./model', () => ({ ask: vi.fn() }));

describe('organize tab grouping', () => {
  const tabs: chrome.tabs.Tab[] = [];
  const ungroup = vi.fn();
  const move = vi.fn();
  const group = vi.fn();
  const updateGroup = vi.fn();

  beforeEach(() => {
    fakeBrowser.reset();
    tabs.length = 0;
    ungroup.mockReset().mockResolvedValue(undefined);
    move.mockReset().mockResolvedValue(undefined);
    group.mockReset().mockResolvedValue(100);
    updateGroup.mockReset().mockResolvedValue({});
    vi.stubGlobal('chrome', {
      storage: fakeBrowser.storage,
      tabs: {
        query: vi.fn(async () => [...tabs]),
        get: vi.fn(async (id: number) => {
          const found = tabs.find((t) => t.id === id);
          if (!found) throw Error('missing');
          return found;
        }),
        group,
        ungroup,
        move,
      },
      tabGroups: { update: updateGroup },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('skips pinned, grouped, and chrome:// tabs and returns none when fewer than 2 eligible', async () => {
    tabs.push(
      { id: 1, index: 0, windowId: 1, pinned: true, groupId: -1, url: 'https://a.com', title: 'A' } as chrome.tabs.Tab,
      { id: 2, index: 1, windowId: 1, pinned: false, groupId: 5, url: 'https://b.com', title: 'B' } as chrome.tabs.Tab,
      { id: 3, index: 2, windowId: 1, pinned: false, groupId: -1, url: 'chrome://settings', title: 'S' } as chrome.tabs.Tab,
      { id: 4, index: 3, windowId: 1, pinned: false, groupId: -1, url: 'https://c.com', title: 'C' } as chrome.tabs.Tab,
    );
    const res = await organize(1, resolveBall({ domain: true }));
    expect(res).toEqual({ status: 'none' });
    expect(group).not.toHaveBeenCalled();
  });

  it('returns error partial when undo token is expired or all groups were modified', async () => {
    const key = 'ball-undo:7';
    // 撤销令牌已过期
    await fakeBrowser.storage.session.set({
      [key]: { id: 'u1', groups: [], until: Date.now() - 1000 },
    });
    expect(await organize(7, resolveBall({ domain: true }), 'u1')).toEqual({ error: 'partial' });

    // 令牌有效但分组成员已被改动，0 个标签页被恢复 -> 返回 error: 'partial'
    tabs.push(
      { id: 10, index: 0, windowId: 7, pinned: false, groupId: 99, url: 'https://a.com' } as chrome.tabs.Tab,
    );
    await fakeBrowser.storage.session.set({
      [key]: {
        id: 'u2',
        groups: [{ groupId: 100, members: [{ id: 10, index: 0, original: 0 }, { id: 11, index: 1, original: 1 }] }],
        until: Date.now() + 60_000,
      },
    });
    expect(await organize(7, resolveBall({ domain: true }), 'u2')).toEqual({ error: 'partial' });
    expect(ungroup).not.toHaveBeenCalled();
  });

  it('restores unchanged grouped tabs on undo and returns done', async () => {
    tabs.push(
      { id: 10, index: 0, windowId: 7, pinned: false, groupId: 100, url: 'https://a.com' } as chrome.tabs.Tab,
      { id: 11, index: 1, windowId: 7, pinned: false, groupId: 100, url: 'https://a.com/2' } as chrome.tabs.Tab,
    );
    await fakeBrowser.storage.session.set({
      'ball-undo:7': {
        id: 'u3',
        groups: [{ groupId: 100, members: [{ id: 10, index: 0, original: 2 }, { id: 11, index: 1, original: 0 }] }],
        until: Date.now() + 60_000,
      },
    });
    expect(await organize(7, resolveBall({ domain: true }), 'u3')).toEqual({ status: 'done' });
    expect(ungroup).toHaveBeenCalledTimes(2);
    expect(move.mock.calls.map(([id, opts]) => [id, opts.index])).toEqual([[11, 0], [10, 2]]);
  });
});
