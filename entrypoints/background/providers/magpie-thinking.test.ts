import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { magpieThinkingCatalog } from '@/lib/persistence/session-storage';
import { refreshMagpieThinking } from './magpie-thinking';

const modelId = 'vendor/new-model';
const reply = () => Response.json({ data: [{ id: modelId, reasoning_levels: ['low', 'max'] }] });

beforeEach(() => {
  fakeBrowser.reset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Magpie thinking refresh', () => {
  it('coalesces concurrent requests and caches declared levels for subsequent chats', async () => {
    const fetch = vi.fn(async () => reply());
    vi.stubGlobal('fetch', fetch);
    expect(await Promise.all([refreshMagpieThinking(modelId), refreshMagpieThinking(modelId)])).toEqual([true, true]);
    await refreshMagpieThinking(modelId);
    expect(fetch).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:3425/v1/models', expect.objectContaining({
      headers: {}, redirect: 'error',
    }));
    expect(await magpieThinkingCatalog.getValue()).toMatchObject({ models: [
      { id: modelId, reasoning: true, levels: { low: 'low', max: 'max' } },
    ] });
  });

  it('keeps the last known levels after malformed responses and HTTP errors', async () => {
    const cached = {
      fetchedAt: 1,
      models: [{ id: modelId, reasoning: true, levels: { high: 'high' } }],
    };
    await magpieThinkingCatalog.setValue(cached);
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const fetch = vi.fn(async () => new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ data: 'invalid' }));
    vi.stubGlobal('fetch', fetch);
    expect(await refreshMagpieThinking(modelId)).toBe(false);
    expect(await refreshMagpieThinking(modelId)).toBe(false);
    expect(await magpieThinkingCatalog.getValue()).toEqual(cached);
    expect(fetch).toHaveBeenCalledTimes(1);
    now += 16_000;
    await refreshMagpieThinking(modelId);
    expect(await magpieThinkingCatalog.getValue()).toEqual(cached);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('refreshes custom Magpie URLs with credentials and preserves concurrent snapshots across endpoints', async () => {
    const urlA = 'https://magpie-a.example/v1';
    const urlB = 'https://magpie-b.example';
    const fetch = vi.fn(async (input: string) => {
      if (input === `${urlA}/models`) {
        return Response.json({ data: [{ id: 'qwen-cn/qwen4-max', reasoning: true, reasoning_levels: ['none', 'low', 'high', 'xhigh'] }] });
      }
      if (input === `${urlB}/v1/models`) {
        return Response.json({ data: [{ id: 'qwen-cn/glm-5.4', reasoning: true, reasoning_levels: ['low', 'high', 'max'] }] });
      }
      return new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', fetch);

    const results = await Promise.all([
      refreshMagpieThinking('qwen-cn/qwen4-max', { baseUrl: urlA, apiKey: 'key-a', headers: { 'x-env': 'a' } }),
      refreshMagpieThinking('qwen-cn/glm-5.4', { baseUrl: urlB, apiKey: 'key-b' }),
    ]);
    expect(results).toEqual([true, true]);
    expect(fetch).toHaveBeenCalledWith(`${urlA}/models`, expect.objectContaining({
      headers: { 'x-env': 'a', authorization: 'Bearer key-a' },
      redirect: 'error',
    }));
    expect(fetch).toHaveBeenCalledWith(`${urlB}/v1/models`, expect.objectContaining({
      headers: { authorization: 'Bearer key-b' },
      redirect: 'error',
    }));

    const stored = await magpieThinkingCatalog.getValue();
    expect(stored?.byUrl?.[urlA]?.models).toEqual([
      { id: 'qwen-cn/qwen4-max', reasoning: true, levels: { off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: 'xhigh', max: null, ultra: null } },
    ]);
    expect(stored?.byUrl?.[`${urlB}/v1`]?.models).toEqual([
      { id: 'qwen-cn/glm-5.4', reasoning: true, levels: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max', ultra: null } },
    ]);
  });
});
