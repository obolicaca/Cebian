import type { ResolvedSearchEngine } from './engines';

// Search page routes from zh-search-pro. Extractors run through the existing
// page-search pipeline and return the same title / URL / snippet records.
function route(id: string, name: string, urlTemplate: string, root: string, item: string, link: string, snippet: string): ResolvedSearchEngine {
  return {
    id: 'custom-' + id, name, urlTemplate, kind: 'custom', enabled: true, modified: false,
    extract: `function extract({ document }) {
  const page = document.querySelector(${JSON.stringify(root)});
  if (/captcha|verify|wappass/i.test(document.location.pathname) ||
      document.querySelector('#seccodeImage, #captcha, form[action*="captcha"]')) {
    return { status: 'blocked', results: [] };
  }
  if (!page) return { status: 'empty', results: [] };
  const results = Array.from(page.querySelectorAll(${JSON.stringify(item)}), row => {
    const a = row.querySelector(${JSON.stringify(link)});
    const title = a?.textContent?.trim();
    if (!title || !/^https?:[/][/]/i.test(a.href)) return null;
    return { title, url: a.href, snippet: row.querySelector(${JSON.stringify(snippet)})?.textContent?.trim() };
  }).filter(Boolean);
  return { status: 'ok', results };
}`,
  };
}

const SEARCH_360 = route('zhsearch360', '360 Search', 'https://www.so.com/s?q={query}',
  '#main, #m-result', '.res-list, .result', 'h3 a, h2 a', '.res-desc, .res-rich, p');
const ZHIHU = route('zhsearchzhihu', 'Zhihu', 'https://www.zhihu.com/search?q={query}&type=content',
  '.SearchMain, main', '.SearchResult-Card, .List-item', 'h2 a, .ContentItem-title a', '.RichContent-inner');
const TOUTIAO = route('zhsearchtoutiao', 'Toutiao', 'https://so.toutiao.com/search?keyword={query}',
  '#search-content, #app, main', '[class*="result-content"], [class*="search-result-card"], article',
  'h2 a, h3 a, a[class*="title"], a[data-title]', 'p, [class*="abstract"]');

const CHINESE_BASE_IDS = new Set(['baidu', 'sogou', 'bing']);

export function selectionSearchEngines(engines: ResolvedSearchEngine[], selection: string): ResolvedSearchEngine[] {
  const hasChineseBase = engines.some(({ id }) => CHINESE_BASE_IDS.has(id));
  const sogouWeixin = engines.find(({ id }) => id === 'sogou-weixin');
  // 设置页未启用任何中文基础引擎（含搜狗微信）时，完全尊重当前配置的顺序与范围。
  if (!hasChineseBase && !sogouWeixin) return engines;

  // Platform names in Chinese are query data, not localized UI strings.
  const vertical = /\u5fae\u4fe1|\u516c\u4f17\u53f7|weixin\.sogou\.com|mp\.weixin\.qq\.com/i.test(selection)
    ? sogouWeixin
    : hasChineseBase && /\u77e5\u4e4e|zhihu\.com/i.test(selection) ? ZHIHU
    : hasChineseBase && /\u4eca\u65e5\u5934\u6761|toutiao\.com/i.test(selection) ? TOUTIAO
    : undefined;

  const withoutVertical = vertical ? engines.filter(({ id }) => id !== vertical.id) : engines;
  if (!/\p{Script=Han}/u.test(selection) || !hasChineseBase) {
    return vertical ? [vertical, ...withoutVertical] : engines;
  }

  // 按设置页排好的相对顺序优先尝试已启用的中文适用引擎，确保与设置页排序及开关联动。
  const chineseDefaults = withoutVertical
    .filter(({ id }) => CHINESE_BASE_IDS.has(id))
    .map((engine) => (engine.id === 'bing'
      ? { ...engine, urlTemplate: engine.urlTemplate.replace(/^https:\/\/www\.bing\.com(?=\/)/, 'https://cn.bing.com') }
      : engine));
  const remaining = withoutVertical.filter(({ id }) => !CHINESE_BASE_IDS.has(id));
  return [...(vertical ? [vertical] : []), ...chineseDefaults, SEARCH_360, ...remaining];
}
