import { afterEach, expect, it, vi } from 'vitest';
import { manualTabs } from './manual-tabs';

const rule = { kind: 'url', url: 'https://example.org/docs', match: 'prefix' } as const;
afterEach(() => vi.unstubAllGlobals());

it('uses the focused matching tab ID without opening a picker', async () => {
  const query = vi.fn().mockResolvedValue([{ id: 0, url: 'https://example.org/docs/a?x=1' }]);
  vi.stubGlobal('chrome', { tabs: { query } });
  expect(await manualTabs(rule)).toEqual({ currentId: 0, choices: [] });
  expect(query).toHaveBeenCalledExactlyOnceWith({ active: true, lastFocusedWindow: true });
});

it('offers only matching normal tabs and keeps distinct IDs for identical URLs', async () => {
  const matching = [
    { id: 9, url: rule.url },
    { id: 12, url: rule.url },
  ];
  const query = vi
    .fn()
    .mockResolvedValueOnce([{ id: 24, url: 'https://example.org/docs-old' }])
    .mockResolvedValueOnce([
      ...matching,
      { id: 8, url: rule.url, incognito: true },
      { url: rule.url },
      { id: 2, url: 'https://other.org/docs' },
    ]);
  vi.stubGlobal('chrome', { tabs: { query } });
  expect(await manualTabs(rule)).toEqual({ currentId: undefined, choices: matching });
});
