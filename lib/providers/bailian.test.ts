import { afterEach, expect, it, vi } from 'vitest';
import { bailianConfig, BAILIAN_BASE_URL, BAILIAN_PROVIDER, fetchBailianModels } from '@/lib/providers/bailian';
import { toModel } from '@/lib/providers/custom-models';
import { listUsableModelGroups } from '@/lib/providers/usable-models';
import { resolveModel } from '@/lib/providers/resolve-model';

afterEach(() => vi.unstubAllGlobals());

it('discovers account models and uses catalog capabilities without listing non-chat services', async () => {
  const fetchMock = vi.fn((input: URL) => {
    if (input.pathname === '/api/v1/models') {
      return Response.json({ success: true, output: { models: [
        {
          model: 'qwen4-max',
          name: 'Qwen4-Max',
          capabilities: ['TG', 'Reasoning', 'VU'],
          features: ['function-calling'],
          inference_metadata: { request_modality: ['Text', 'Image', 'Video'], response_modality: ['Text'] },
          model_info: { context_window: 1_000_000, max_output_tokens: 131_072 },
        },
        { model: 'audio-service', capabilities: ['TTS'], inference_metadata: { response_modality: ['Audio'] } },
        { model: 'unlisted-model', capabilities: ['TG'] },
      ] } });
    }
    return input.searchParams.get('after')
      ? Response.json({ data: [{ id: 'qwen4-max' }, { id: 'qwen-plus' }] })
      : Response.json({ data: [
        { id: 'qwen4-max' }, { id: 'audio-service' }, { id: 'qwen3.8-omni-flash-realtime' },
      ], has_more: true, last_id: 'qwen3.8-omni-flash-realtime' });
  });
  vi.stubGlobal('fetch', fetchMock);

  const models = await fetchBailianModels('test-key');
  expect(models.map(({ modelId }) => modelId)).toEqual(['qwen4-max', 'qwen-plus']);
  expect(models[0]).toMatchObject({
    image: true, reasoning: true, toolCalling: true, contextWindow: 1_000_000, maxTokens: 131_072,
  });
  const config = bailianConfig(models);
  expect(listUsableModelGroups({}, [config])).toEqual([]);
  expect(listUsableModelGroups({
    [BAILIAN_PROVIDER]: { authType: 'apiKey', apiKey: 'test-key', verified: true, discoveredModels: models },
  }, [config])[0].models).toHaveLength(2);
  expect(resolveModel({ provider: BAILIAN_PROVIDER, modelId: 'qwen4-max' }, {}, [config])).toBeNull();
  expect(toModel({ ...config, baseUrl: 'https://other.example/v1', headers: { Authorization: 'unexpected' } }, models[0]))
    .toMatchObject({ baseUrl: BAILIAN_BASE_URL, input: ['text', 'image'], reasoning: true });
  expect(fetchMock.mock.calls.every(([url]) => url.origin === new URL(BAILIAN_BASE_URL).origin)).toBe(true);
});
