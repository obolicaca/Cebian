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
});
