import { describe, expect, it, vi } from 'vitest';
import { enabledSearchEngines } from './engines';
import { selectionSearchEngines } from './selection-engines';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));

describe('selection search engines', () => {
  const configured = enabledSearchEngines({ builtin: {}, custom: [] });

  it('prefers Baidu, Bing China and 360 for Chinese queries', () => {
    const result = selectionSearchEngines(configured, '\u91d1\u5c71\u529e\u516c WPS');
    expect(result.slice(0, 3).map((engine) => new URL(engine.urlTemplate).host))
      .toEqual(['www.baidu.com', 'cn.bing.com', 'www.so.com']);
  });

  it('prefers the named platform and retains general fallbacks', () => {
    const result = selectionSearchEngines(configured, '\u5fae\u4fe1\u516c\u4f17\u53f7');
    expect(result.slice(0, 2).map((engine) => new URL(engine.urlTemplate).host))
      .toEqual(['weixin.sogou.com', 'www.baidu.com']);
  });

  it('keeps the configured order for ordinary non-Chinese searches', () => {
    expect(selectionSearchEngines(configured, 'Browser extensions')).toBe(configured);
  });

  it('does not introduce external routes when the base Chinese engines are disabled', () => {
    const custom = [{ ...configured[0], id: 'custom-testengine', kind: 'custom' as const }];
    expect(selectionSearchEngines(custom, '\u5fae\u4fe1\u516c\u4f17\u53f7')).toBe(custom);
  });
});
