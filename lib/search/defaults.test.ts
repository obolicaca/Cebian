import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import { getBuiltinSearchEngine } from '@/lib/search/defaults';
import { EXTRACT_CSP_BLOCKED, runExtractInPage, validateExtractScript } from '@/lib/search/extract';
import { BUILTIN_SEARCH_ENGINE_IDS } from '@/lib/search/types';

vi.mock('@/lib/i18n', () => ({
  t: (key: string) => key,
}));

const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

function emptyDocument() {
  return {
    querySelector: () => null,
    querySelectorAll: () => [],
    baseURI: 'https://example.test/',
    location: { hostname: 'www.example.test', pathname: '/search' },
  };
}

// 内置脚本写在模板字面量里，反斜杠会被字面量吃掉一层，光靠 tsc 看不出脚本自身的语法错误。
// 这里用真正的 runner 在一个「什么都查不到」的最小 document 上把每份脚本跑一遍。
beforeAll(() => {
  (globalThis as any).document = emptyDocument();
});
afterAll(() => {
  delete (globalThis as any).document;
});

describe('内置引擎默认脚本', () => {
  it.each(BUILTIN_SEARCH_ENGINE_IDS)('%s：能解析、定义了 extract、在空页面上返回 empty', async (id) => {
    (globalThis as any).document = emptyDocument();
    const def = getBuiltinSearchEngine(id)!;
    expect(validateExtractScript(def.extract)).toBe(true);
    const raw = await runExtractInPage(def.extract, 'q', EXTRACT_CSP_BLOCKED);
    expect(raw.startsWith('Error: ')).toBe(false);
    expect(JSON.parse(raw)).toEqual({ status: 'empty', results: [] });
  });

  it('Google / 百度 / 搜狗 / 搜狗微信在拦截页特征上返回 blocked', async () => {
    (globalThis as any).document = emptyDocument();
    (globalThis as any).document.location = { hostname: 'www.google.com', pathname: '/sorry/index' };
    expect(JSON.parse(await runExtractInPage(getBuiltinSearchEngine('google')!.extract, 'q', EXTRACT_CSP_BLOCKED)).status).toBe('blocked');
    (globalThis as any).document.location = { hostname: 'wappass.baidu.com', pathname: '/' };
    expect(JSON.parse(await runExtractInPage(getBuiltinSearchEngine('baidu')!.extract, 'q', EXTRACT_CSP_BLOCKED)).status).toBe('blocked');
    (globalThis as any).document.location = { hostname: 'www.sogou.com', pathname: '/captcha/' };
    expect(JSON.parse(await runExtractInPage(getBuiltinSearchEngine('sogou')!.extract, 'q', EXTRACT_CSP_BLOCKED)).status).toBe('blocked');
    (globalThis as any).document.location = { hostname: 'www.sogou.com', pathname: '/antispider/' };
    expect(JSON.parse(await runExtractInPage(getBuiltinSearchEngine('sogou-weixin')!.extract, 'q', EXTRACT_CSP_BLOCKED)).status).toBe('blocked');
  });

  it('搜狗：抽取有效结果与摘要，过滤站内二次搜索、非 http(s) 与重复链接', async () => {
    const { document } = parseHTML(`
      <div id="main"><div class="results">
        <div class="vrwrap">
          <h3 class="vr-title"><a href="/link?url=abc" linkurl="https://help.aliyun.com/bailian">  阿里云   百炼 API  </a></h3>
          <div class="space-txt">  官方   文档摘要  </div>
        </div>
        <div class="vrwrap">
          <h3 class="vr-title"><a href="/link?url=dup" linkurl="https://help.aliyun.com/bailian">重复条目</a></h3>
        </div>
        <div class="vrwrap">
          <h3 class="vr-title"><a href="/sogou?query=more">站内二次搜索</a></h3>
        </div>
        <div class="vrwrap">
          <h3 class="vr-title"><a href="javascript:void(0)">非法协议</a></h3>
        </div>
      </div></div>
    `);
    Object.defineProperty(document, 'baseURI', { value: 'https://www.sogou.com/sogou?ie=utf8&query=test', configurable: true });
    (globalThis as any).document = document;
    const raw = await runExtractInPage(getBuiltinSearchEngine('sogou')!.extract, 'test', EXTRACT_CSP_BLOCKED);
    expect(JSON.parse(raw)).toEqual({
      status: 'ok',
      results: [
        {
          title: '阿里云 百炼 API',
          url: 'https://help.aliyun.com/bailian',
          snippet: '官方 文档摘要',
        },
      ],
    });
  });

  it('搜狗微信：仅抽取 mp.weixin.qq.com 文章并拼接公众号元数据与摘要', async () => {
    const { document } = parseHTML(`
      <div id="pc-search-results">
        <article>
          <a data-log="title_0" href="https://mp.weixin.qq.com/s/abc123">  绘本阅读推荐《你好》  </a>
          <p data-log="summary_0">  一段   文章摘要  </p>
          <div data-log="metainfo_0"><span>小周小语</span><span>2025-07-12</span></div>
        </article>
        <article>
          <a data-log="title_1" href="https://mp.weixin.qq.com/s/abc123">重复文章</a>
        </article>
        <article>
          <a data-log="title_2" href="https://example.com/not-wechat">非公众号外链</a>
        </article>
      </div>
    `);
    Object.defineProperty(document, 'baseURI', { value: 'https://www.sogou.com/iweixin?tab=weixin_vertical&query=test', configurable: true });
    (globalThis as any).document = document;
    const raw = await runExtractInPage(getBuiltinSearchEngine('sogou-weixin')!.extract, 'test', EXTRACT_CSP_BLOCKED);
    expect(JSON.parse(raw)).toEqual({
      status: 'ok',
      results: [
        {
          title: '绘本阅读推荐《你好》',
          url: 'https://mp.weixin.qq.com/s/abc123',
          snippet: '小周小语 · 2025-07-12 | 一段 文章摘要',
        },
      ],
    });
  });
});
