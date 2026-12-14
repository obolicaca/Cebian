import { afterEach, expect, it, vi } from 'vitest';
import { freeServices, resolveBall, type FreeService } from '@/lib/page-actions/ball';
import { translateFree } from './free-translation';

const examples: Record<FreeService, unknown> = {
  google: [['你好', 'en']],
  microsoft: [{ translations: [{ text: '你好' }] }],
  vivaldi: { translatedText: ['你好'] },
  volcengine: { translation: '你好' },
  youdao: { input: 'Hello', fanyi: { input: 'Hello', tran: '你好' } },
  alibaba: { success: true, data: { translateText: '你好' } },
  so360: { data: { fanyi: '你好' } },
  iTranslate: { target: { text: '你好' } },
  pons: { text: '你好' },
  lara: { status: 200, content: { translations: [{ translation: '你好' }] } },

};

afterEach(() => vi.unstubAllGlobals());

it('offers only verified services and never routes a retired selection to a remote model', () => {
  expect([...freeServices].sort()).toEqual([
    'alibaba', 'google', 'iTranslate', 'lara', 'microsoft', 'pons', 'so360', 'vivaldi', 'volcengine', 'youdao',
  ]);
  expect(resolveBall({ service: 'mint', auto: true } as never)).toMatchObject({ service: 'unavailable', auto: false });
});

it.each(freeServices)('persists and parses %s without sending cookies', async (service) => {
  expect(resolveBall({ service }).service).toBe(service);
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.credentials).toBe('omit');
    expect(init.cache).toBe('no-store');
    expect(init.redirect).toBe('error');
    if (url.endsWith('/csrftoken'))
      return Response.json({ headerName: 'X-XSRF-TOKEN_PROPERTY_ITEM', token: 'fixture' });
    return Response.json(examples[service]);
  });
  vi.stubGlobal('fetch', fetcher);
  expect(await translateFree(service, 'Hello', 'zh-CN')).toBe('你好');
  expect(fetcher).toHaveBeenCalledTimes(service === 'alibaba' ? 2 : 1);
});

it('rechecks a mismatched Youdao response without accepting the wrong entry', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ input: 'Other', fanyi: { tran: '误译' } }))
    .mockResolvedValueOnce(Response.json({ input: 'Hello', ec: { word: { 'return-phrase': 'hello', trs: [{ tran: '你好' }] } } }));
  vi.stubGlobal('fetch', fetcher);
  expect(await translateFree('youdao', 'Hello!', 'zh-CN')).toBe('你好！');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('sends repeated Google form fields and retains duplicate slots', async () => {
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    expect((init.body as URLSearchParams).getAll('q')).toEqual(['one', 'two', 'one']);
    return Response.json([['一', 'en'], ['二', 'en'], ['一', 'en']]);
  });
  vi.stubGlobal('fetch', fetcher);
  expect(await translateFree('google', 'one\ntwo\none', 'zh-CN')).toBe('一\n二\n一');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('retries a truncated Microsoft batch without mapping partial results', async () => {
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(new URL(url).searchParams.get('to')).toBe('zh-Hant');
    const texts = JSON.parse(String(init.body));
    const text = texts.length > 1 ? '错误' : texts[0] === 'one' ? '一' : '二';
    return Response.json([{ translations: [{ text }] }]);
  });
  vi.stubGlobal('fetch', fetcher);
  expect(await translateFree('microsoft', 'one\ntwo', 'zh-TW')).toBe('一\n二');
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('bounds a long URL query and reassembles its original line', async () => {
  const parts: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const part = new URL(url).searchParams.get('q')!;
    expect(part.length).toBeLessThanOrEqual(500);
    parts.push(part);
    return Response.json({ input: part, fanyi: { input: part, tran: '你好' } });
  });
  const text = 'a'.repeat(499) + '🚆more';
  expect(await translateFree('youdao', text, 'zh-CN')).toBe('你好你好');
  expect(parts.join('')).toBe(text);
});

it('rejects an unsupported target before transmission', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  await expect(translateFree('youdao', 'one', 'de')).rejects.toThrow('unsupported');
  expect(fetcher).not.toHaveBeenCalled();
});

it('uses one marked request when a provider preserves every boundary', async () => {
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    expect(JSON.parse(String(init.body)).source.text).toBe('847200 one\n847201 two');
    return Response.json({ target: { text: '847200 一847201二' } });
  });
  vi.stubGlobal('fetch', fetcher);
  expect(await translateFree('iTranslate', 'one\ntwo', 'zh-CN')).toBe('一\n二');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('recovers only the unmarked line if the other indices match their own lines', async () => {
  const send = vi.fn().mockResolvedValueOnce(Response.json({target: {text: '847200 一\n错误\n847202 三'}}))
    .mockResolvedValueOnce(Response.json({target: {text: '二'}}));
  vi.stubGlobal('fetch', send);
  expect(await translateFree('iTranslate', 'one\ntwo\nthree', 'zh-CN')).toEqual('一\n二\n三');
  expect(send).toHaveBeenCalledTimes(2);
  expect(JSON.parse(send.mock.calls[1][1].body).source.text).toEqual('two');
});

it('preserves lines for a service that merges newlines', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ translation: '847200 一二' }))
    .mockResolvedValueOnce(Response.json({ translation: '一' }))
    .mockResolvedValueOnce(Response.json({ translation: '二' }));
  vi.stubGlobal('fetch', fetcher);
  expect(await translateFree('volcengine', 'one\ntwo', 'zh-CN')).toBe('一\n二');
});

it('does not send throttled text to another provider', async () => {
  const fetcher = vi.fn(async () => new Response(null, { status: 429 }));
  vi.stubGlobal('fetch', fetcher);
  await expect(translateFree('google', 'one', 'zh-CN')).rejects.toThrow('quota');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('omits the Vivaldi source for detection and maps explicit Chinese variants', async () => {
  const bodies: unknown[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ translatedText: ['Hello'] });
  });
  await translateFree('vivaldi', '你好', 'en');
  await translateFree('vivaldi', '你好', 'en', undefined, 'zh-TW');
  expect(bodies).toEqual([{ q: ['你好'], target: 'en' }, { q: ['你好'], source: 'zh-Hant', target: 'en' }]);
});

it.each(['youdao', 'so360'] as const)('rejects unsupported explicit sources on %s', async service => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  await expect(translateFree(service, 'Bonjour', 'zh-CN', undefined, 'fr')).rejects.toThrow('unsupported');
  expect(fetcher).not.toHaveBeenCalled();
});
