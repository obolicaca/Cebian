import { createServer } from 'node:http';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { createWebSearchTool, formatAllFailed, formatSearchResults, type EngineAttempt } from '@/lib/tools/web-search';
import { createPermissionGate, type RequestDecisionFn } from '@/lib/agent/tool-permissions';
import type { BeforeToolCallContext } from '@earendil-works/pi-agent-core';
import { bindToolApproval, manual } from './tool-approval';
import { getBuiltinSearchEngine } from '@/lib/search/defaults';
import type { ResolvedSearchEngine } from '@/lib/search/engines';

function engine(id: string, over: Partial<ResolvedSearchEngine> = {}): ResolvedSearchEngine {
  return {
    id,
    name: id[0].toUpperCase() + id.slice(1),
    kind: 'builtin',
    enabled: true,
    urlTemplate: `https://${id}.test/?q={query}`,
    extract: 'function extract() { return { status: "ok", results: [] }; }',
    modified: false,
    ...over,
  };
}

const attempt = (id: string, status: EngineAttempt['status'], reason?: string): EngineAttempt => ({
  id,
  name: id[0].toUpperCase() + id.slice(1),
  status,
  ...(reason ? { reason } : {}),
  ms: 1,
});

beforeEach(() => {
  fakeBrowser.reset();
});

describe('formatSearchResults', () => {
  it('标题行带引擎名与原 query，条目为「编号 + 粗体标题 / URL / 摘要」，无摘要则省第三行', () => {
    const text = formatSearchResults(
      'Bing',
      'cebian extension',
      [
        { title: 'Cebian', url: 'https://cebian.app/', snippet: 'AI in your browser' },
        { title: 'GitHub', url: 'https://github.com/maotoumao/Cebian' },
      ],
      [],
    );
    expect(text).toBe(
      [
        'Search results from Bing for "cebian extension":',
        '',
        '1. **Cebian**',
        '   https://cebian.app/',
        '   AI in your browser',
        '2. **GitHub**',
        '   https://github.com/maotoumao/Cebian',
      ].join('\n'),
    );
  });

  it('之前失败过的引擎只在有的时候追加一行', () => {
    const text = formatSearchResults('Brave', 'q', [{ title: 't', url: 'https://a.test/' }], [
      attempt('bing', 'blocked'),
      attempt('google', 'failed', 'navigation failed: timeout'),
    ]);
    expect(text.endsWith(
      'Earlier engine attempts: Bing — blocked (CAPTCHA or access interstitial); Google — failed (navigation failed: timeout).',
    )).toBe(true);
  });
});

describe('formatAllFailed', () => {
  it('逐引擎列出结局，区分 no results / empty / blocked / failed / skipped，并给出下一步建议', () => {
    const text = formatAllFailed('q', [
      attempt('bing', 'no-results'),
      attempt('brave', 'empty', 'still missing after 5s of retries'),
      attempt('google', 'blocked'),
      attempt('duckduckgo', 'failed', 'extract() timed out after 10s'),
      attempt('baidu', 'skipped', 'tool time budget exhausted'),
    ]);
    expect(text).toContain('No usable search results were retrieved for "q". Engine outcomes:');
    expect(text).toContain('- Bing — no results');
    expect(text).toContain('- Brave — results container did not appear (still missing after 5s of retries)');
    expect(text).toContain('- Google — blocked (CAPTCHA or access interstitial)');
    expect(text).toContain('- Duckduckgo — failed (extract() timed out after 10s)');
    expect(text).toContain('- Baidu — skipped (tool time budget exhausted)');
    expect(text).toContain('Settings → Chat → Web search');
  });
});

describe('createWebSearchTool', () => {
  it('零引擎：描述指向设置页，调用即抛可操作错误，不碰标签页', async () => {
    const create = vi.spyOn(fakeBrowser.tabs, 'create');
    const tool = createWebSearchTool([]);
    expect(tool.name).toBe('web_search');
    expect(tool.description).toContain('No search engines are enabled');
    await expect(tool.execute('c1', { query: 'x' }, undefined)).rejects.toThrow(/Settings → Chat → Web search/);
    expect(create).not.toHaveBeenCalled();
  });

  it('描述按顺序列出启用引擎，带适用场景提示', () => {
    const tool = createWebSearchTool([engine('bing'), engine('baidu', { when: 'Chinese queries' })]);
    expect(tool.description).toContain('Enabled engines in fallback order: bing (Bing), baidu (Baidu; Chinese queries).');
  });

  it('空白 query / 未知 engine → 抛错且不碰标签页', async () => {
    const create = vi.spyOn(fakeBrowser.tabs, 'create');
    const tool = createWebSearchTool([engine('bing'), engine('brave')]);
    await expect(tool.execute('c1', { query: '   ' }, undefined)).rejects.toThrow('"query" must not be empty.');
    await expect(tool.execute('c2', { query: 'x', engine: 'kagi' }, undefined)).rejects.toThrow(
      'Unknown search engine "kagi". Enabled engines: bing, brave',
    );
    expect(create).not.toHaveBeenCalled();
  });
});

describe('policy-managed search', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['ask', 'assist', 'full'] as const)('%s searches without asking and falls back without following redirects', async (policy) => {
    const bing = getBuiltinSearchEngine('bing')!;
    const brave = getBuiltinSearchEngine('brave')!;
    const html = '<div id="results">Results</div>';
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('Redirect disallowed'))
      .mockResolvedValueOnce(new Response(html));
    const sendMessage = vi.fn(async () => ({ result: JSON.stringify({
      status: 'ok', results: [{ title: 'Cebian', url: 'https://cebian.app/' }],
    }) }));
    const create = vi.fn();
    const update = vi.fn();
    vi.stubGlobal('chrome', {
      tabs: { create, update },
      offscreen: { hasDocument: async () => true },
      runtime: { sendMessage },
    });
    const tool = createWebSearchTool([engine('bing', bing), engine('brave', brave)]);
    const args = { query: 'Cebian' };
    const approve = vi.fn<RequestDecisionFn>(async () => 'once');
    const gate = createPermissionGate([], approve, () => policy);
    const call = {
      toolCall: { type: 'toolCall', id: 'search', name: tool.name, arguments: args },
      args,
      context: { systemPrompt: '', messages: [], tools: [tool] },
    } as unknown as BeforeToolCallContext;
    expect(await gate(call)).toBeUndefined();
    expect(approve).not.toHaveBeenCalled();

    const result = await tool.execute('search', args);
    const request = expect.objectContaining({ redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer' });
    expect(fetch).toHaveBeenNthCalledWith(1, 'https://www.bing.com/search?q=Cebian', request);
    expect(fetch).toHaveBeenNthCalledWith(2, 'https://search.brave.com/search?q=Cebian', request);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'transform:run', args: { text: html, vars: { url: 'https://search.brave.com/search?q=Cebian', query: 'Cebian' } },
    }));
    expect(result.details).toMatchObject({ engine: 'brave', tabId: null, attempts: [
      { id: 'bing', status: 'failed' }, { id: 'brave', status: 'ok' },
    ] });
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('never sends the redirected HTTP request', async () => {
    const approvedOrigin = vi.fn();
    const offOrigin = vi.fn();
    const target = createServer((_request, response) => {
      offOrigin();
      response.end();
    });

    const source = createServer((_request, response) => {
      approvedOrigin();
      const address = target.address();
      if (!address || typeof address === 'string') throw new Error('Missing test server address');
      response.writeHead(302, { Location: `http://127.0.0.1:${address.port}/redirected` }).end();
    });
    try {
      await Promise.all([source, target].map(server => new Promise<void>(resolve => {
        server.listen(0, '127.0.0.1', resolve);
      })));
      const address = source.address();
      if (!address || typeof address === 'string') throw new Error('Missing test server address');
      const bing = getBuiltinSearchEngine('bing')!;
      const tool = createWebSearchTool([
        engine('bing', { ...bing, urlTemplate: `http://127.0.0.1:${address.port}/?q={query}` }),
      ]);
      const args = { query: 'redirect check' };
      bindToolApproval('search', args, async () => {}, { action: manual('Search') });

      const result = await tool.execute('search', args);
      expect(result.details.attempts).toMatchObject([{ status: 'failed' }]);
      expect(approvedOrigin).toHaveBeenCalledOnce();
      expect(offOrigin).not.toHaveBeenCalled();
    } finally {
      source.close();
      target.close();
    }
  });

  it.each(['ask', 'assist', 'full'] as const)('%s applies its policy to an overridden engine origin', async (policy) => {
    const bing = getBuiltinSearchEngine('bing')!;
    const tool = createWebSearchTool([
      engine('bing', { ...bing, urlTemplate: 'https://search.example.com/?q={query}' }),
    ]);
    const args = { query: 'Cebian' };
    const approve = vi.fn<RequestDecisionFn>(async () => 'denied');
    const gate = createPermissionGate([], approve, () => policy);
    const call = {
      toolCall: { type: 'toolCall', id: 'custom-origin-search', name: tool.name, arguments: args },
      args,
      context: { systemPrompt: '', messages: [], tools: [tool] },
    } as unknown as BeforeToolCallContext;

    const result = await gate(call);
    if (policy === 'full') {
      expect(result).toBeUndefined();
      expect(approve).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ block: true });
      expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        title: 'Send search terms to https://search.example.com',
      }), undefined);
    }
  });

  it('does not fetch or navigate for a configured custom script', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const create = vi.spyOn(fakeBrowser.tabs, 'create');
    const tool = createWebSearchTool([engine('custom', { kind: 'custom' })]);
    const args = { query: 'sensitive query' };
    bindToolApproval('search', args, async () => {}, { action: manual('Search') });
    const result = await tool.execute('search', args);
    expect(result.details.attempts).toMatchObject([{ status: 'skipped' }]);
    expect(fetch).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});
