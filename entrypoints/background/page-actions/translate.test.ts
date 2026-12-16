import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { resolveBall } from '@/lib/page-actions/ball';
import { translateBatch } from './translate';
import { ask } from './model';

vi.mock('./model', () => ({ ask: vi.fn() }));
beforeEach(() => {
  fakeBrowser.reset();
  vi.stubGlobal('chrome', fakeBrowser);
});
afterEach(() => vi.unstubAllGlobals());

it('matches numbered AI lines out of order and leaves missing or ambiguous slots retriable', async () => {
  const model = {provider: 'custom:local', modelId: 'test'};
  const options = resolveBall({service:'model', translationModel:model, cache:'session'});
  const run = () => translateBatch(options, ['one','two','three'], 'zh-CN', false, 'doc', new AbortController().signal);
  vi.mocked(ask).mockResolvedValueOnce('[2] 三\n[0] 一\n[1] 错\n[1] 二').mockResolvedValueOnce('二');
  expect(await run()).toEqual(['一', null, '三']);
  expect(await run()).toEqual(['一', '二', '三']);
  expect(vi.mocked(ask).mock.calls.at(-1)?.[2]).toEqual('two');
});

it('translates 32 distinct paragraphs in one request and only sends cache misses afterwards', async () => {
  const opts = resolveBall({ service: 'microsoft', cache: 'session' });
  const input = Array.from({length: 32}, (_, i) => 'ticket ' + i);
  const fetched: string[][] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const texts = JSON.parse(String(init.body)) as string[];
    fetched.push(texts);
    return Response.json(texts.map(t => ({translations: [{text: '译' + t}]})));
  });
  const send = (texts: string[], sensitive = false) =>
    translateBatch(opts, texts, 'zh-CN', sensitive, 'tab', new AbortController().signal);
  expect(await send(input)).toEqual(input.map(t => '译' + t));
  expect(await send(['ticket 12', 'other'])).toEqual(['译ticket 12', '译other']);
  await send(['ticket 12'], true);
  expect(fetched).toEqual([input, ['other'], ['ticket 12']]);
  const ready = vi.fn();
  vi.stubGlobal('fetch', async () => new Response(null, {status: 429}));
  await expect(translateBatch(opts, ['ticket 7', 'uncached'], 'zh-CN', false, 'tab',
    new AbortController().signal, ready)).rejects.toThrow('quota');
  expect(ready).toHaveBeenCalledWith(['译ticket 7', null]);
});

it('separates cached translations by source and forwards explicit languages', async () => {
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const params = new URL(url).searchParams;
    expect(params.get('tl')).toBe('fr');
    requests.push(params.get('sl')!);
    return Response.json([params.get('sl') === 'de' ? 'poison' : 'cadeau']);
  });
  const run = (sourceLanguage: string) => translateBatch(
    resolveBall({ service: 'google', sourceLanguage, cache: 'session' }), ['Gift'], 'fr', false, 'doc',
    new AbortController().signal,
  );
  expect(await run('')).toEqual(['cadeau']);
  expect(await run('de')).toEqual(['poison']);
  expect(await run('')).toEqual(['cadeau']);
  expect(requests).toEqual(['auto', 'de']);
});

it('ignores blank separator lines in numbered AI batch output', async () => {
  const model = { provider: 'custom:local', modelId: 'test' };
  const options = resolveBall({ service: 'model', translationModel: model, cache: 'page' });
  vi.mocked(ask).mockResolvedValueOnce('[0] 你好\n\n[1] 世界\n');
  const out = await translateBatch(options, ['hello', 'world'], 'zh-CN', false, 'doc', new AbortController().signal);
  expect(out).toEqual(['你好', '世界']);
});

it('shares cache entries between chat and model services when using the same model identity', async () => {
  const model = { provider: 'custom:local', modelId: 'shared' };
  vi.mocked(ask).mockReset().mockResolvedValueOnce('你好');
  const fromChat = await translateBatch(
    resolveBall({ service: 'chat', cache: 'session' }),
    ['hello'],
    'zh-CN',
    false,
    'doc',
    new AbortController().signal,
    undefined,
    model,
  );
  const fromModel = await translateBatch(
    resolveBall({ service: 'model', translationModel: model, cache: 'session' }),
    ['hello'],
    'zh-CN',
    false,
    'doc',
    new AbortController().signal,
  );
  expect(fromChat).toEqual(['你好']);
  expect(fromModel).toEqual(['你好']);
  expect(ask).toHaveBeenCalledTimes(1);
});
