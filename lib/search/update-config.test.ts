import { beforeEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { searchEnginesConfig } from '@/lib/persistence/storage';
import { moveSearchEngine, setSearchEngineEnabled } from './edit-config';
import { enabledSearchEngines } from './engines';
import { updateSearchEngines } from './update-config';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));
beforeEach(() => { fakeBrowser.reset(); });

it('无 Web Locks 时失败的写入不回滚成功排序，也不阻塞后续编辑', async () => {
  vi.stubGlobal('navigator', {});
  try {
    const results = await Promise.allSettled([
      updateSearchEngines(config => moveSearchEngine(config, 'google', 'bing')),
      updateSearchEngines(() => { throw new Error('save failed'); }),
      updateSearchEngines(config => setSearchEngineEnabled(config, 'brave', false)),
    ]);
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    const saved = await searchEnginesConfig.getValue();
    expect(saved.order).toEqual(['google', 'bing', 'brave', 'duckduckgo', 'baidu', 'sogou', 'sogou-weixin']);
    expect(saved.builtin.brave?.enabled).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('连续排序与开关写入基于最新配置，重新读取时保留所有成功操作', async () => {
  await Promise.all([
    updateSearchEngines(config => moveSearchEngine(config, 'baidu', 'bing')),
    updateSearchEngines(config => setSearchEngineEnabled(config, 'bing', false)),
    updateSearchEngines(config => moveSearchEngine(config, 'google', -1)),
  ]);
  const saved = await searchEnginesConfig.getValue();
  expect(saved.order).toEqual(['baidu', 'bing', 'google', 'brave', 'duckduckgo', 'sogou', 'sogou-weixin']);
  expect(enabledSearchEngines(saved).map(e => e.id)).toEqual(['baidu', 'google', 'brave', 'duckduckgo', 'sogou', 'sogou-weixin']);
});
