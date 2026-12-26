import { describe, expect, it, vi } from 'vitest';
import { enabledSearchEngines } from './engines';
import { selectionSearchEngines } from './selection-engines';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));

describe('selection search engines', () => {
  const configured = enabledSearchEngines({ builtin: {}, custom: [] });

  it('prefers configured Chinese engines in Settings order followed by 360', () => {
    const result = selectionSearchEngines(configured, '\u91d1\u5c71\u529e\u516c WPS');
    expect(result.slice(0, 4).map((engine) => new URL(engine.urlTemplate).host))
      .toEqual(['cn.bing.com', 'www.baidu.com', 'www.sogou.com', 'www.so.com']);
  });

  it('respects Settings order when Sogou is moved first for Chinese queries', () => {
    const sogouFirst = enabledSearchEngines({
      builtin: {},
      custom: [],
      order: ['sogou', 'bing', 'baidu'],
    });
    const result = selectionSearchEngines(sogouFirst, '\u963f\u91cc\u4e91\u767e\u70bc API');
    expect(result.slice(0, 3).map((engine) => engine.id))
      .toEqual(['sogou', 'bing', 'baidu']);
  });

  it('uses configured sogou-weixin first for WeChat queries without duplicates', () => {
    const result = selectionSearchEngines(configured, '\u5fae\u4fe1\u516c\u4f17\u53f7');
    expect(result[0].id).toBe('sogou-weixin');
    expect(result.filter((engine) => engine.id === 'sogou-weixin')).toHaveLength(1);
    expect(result.slice(0, 3).map((engine) => new URL(engine.urlTemplate).pathname))
      .toEqual(['/iweixin', '/search', '/s']);
  });

  it('does not force WeChat search when sogou-weixin is disabled in Settings', () => {
    const withoutWeixin = enabledSearchEngines({
      builtin: { 'sogou-weixin': { enabled: false } },
      custom: [],
    });
    const result = selectionSearchEngines(withoutWeixin, '\u5fae\u4fe1\u516c\u4f17\u53f7');
    expect(result.some((engine) => engine.id === 'sogou-weixin')).toBe(false);
    expect(result[0].id).toBe('bing');
  });

  it('keeps the configured order for ordinary non-Chinese searches', () => {
    expect(selectionSearchEngines(configured, 'Browser extensions')).toBe(configured);
  });

  it('does not introduce external routes when the base Chinese engines are disabled', () => {
    const custom = [{ ...configured[0], id: 'custom-testengine', kind: 'custom' as const }];
    expect(selectionSearchEngines(custom, '\u5fae\u4fe1\u516c\u4f17\u53f7')).toBe(custom);
  });
});
