import { describe, it, expect } from 'vitest';
import { applyFetchedSelection, supportsToolCalling, toModel } from '@/lib/providers/custom-models';
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import { streamSimple } from '@earendil-works/pi-ai/compat';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { isMagpieProvider, magpieBaseUrl, magpieCatalogBaseUrl, type MagpieProtocol } from './magpie';
import type { CustomModelDef, CustomProviderConfig } from '@/lib/persistence/storage';

const configured: CustomModelDef = {
  modelId: 'gpt-x',
  name: 'gpt-x',
  reasoning: true,
  image: true,
  contextWindow: 200000,
  maxTokens: 4096,
};

describe('Magpie gateway requests', () => {
  const config: CustomProviderConfig = { id: 'existing-id', name: 'Magpie', baseUrl: magpieBaseUrl('openai-completions'), models: [] };
  const route = { modelId: 'group/cheap-first', name: 'Magpie route', reasoning: false, maxTokens: 64 };
  const protocols: [MagpieProtocol, string, string][] = [
    ['openai-completions', '/v1/chat/completions', 'authorization'],
    ['openai-responses', '/v1/responses', 'authorization'],
    ['anthropic-messages', '/v1/messages', 'x-api-key'],
    ['google-generative-ai', '/v1beta/models/group/cheap-first:streamGenerateContent', 'x-goog-api-key'],
  ];

  it('keeps the legacy model identity and defaults to Chat Completions', () => {
    expect(toModel(config, route)).toMatchObject({ api: 'openai-completions', provider: 'custom:existing-id', id: route.modelId });
  });

  it.each(protocols)('routes %s to the native gateway endpoint', async (protocol, path, authHeader) => {
    const baseUrl = magpieBaseUrl(protocol);
    expect(magpieCatalogBaseUrl(baseUrl)).toBe(config.baseUrl);
    const model = toModel({ ...config, baseUrl, magpieProtocol: protocol }, route);
    const requests: Request[] = [];
    const reply = streamSimple(model, {
      messages: [{ role: 'user', content: 'Reply with OK.', timestamp: 1 }],
    }, {
      apiKey: 'fixture-key',
      fetch: async (input, init) => {
        requests.push(new Request(input, init));
        return new Response('Unavailable', { status: 400 });
      },
    });
    expect((await reply.result()).stopReason).toBe('error');
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(new URL(request.url).pathname).toBe(path);
    expect(request.headers.get(authHeader)).toContain('fixture-key');
    if (protocol !== 'google-generative-ai') {
      expect(await request.json()).toMatchObject({ model: route.modelId });
    }
  });

  it.each(protocols)('uses %s on a standalone custom provider without claiming the Magpie preset', (protocol) => {
    const custom = { ...config, name: 'Token Switch Ultra', baseUrl: 'http://127.0.0.1:15722/v1', protocol };
    expect(isMagpieProvider(custom)).toBe(false);
    expect(toModel(custom, route)).toMatchObject({ api: protocol,
      baseUrl: protocol === 'google-generative-ai' ? 'http://127.0.0.1:15722/v1beta' : custom.baseUrl });
  });

  it.each(protocols)('cancels an in-flight %s request', async (protocol) => {
    const model = toModel({ ...config, baseUrl: magpieBaseUrl(protocol), magpieProtocol: protocol }, route);
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const reply = streamSimple(model, {
      messages: [{ role: 'user', content: 'Reply with OK.', timestamp: 1 }],
    }, {
      apiKey: 'fixture-key',
      signal: controller.signal,
      fetch: (input, init) => {
        const { signal } = new Request(input, init);
        started.resolve();
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    });
    await started.promise;
    controller.abort();
    expect((await reply.result()).stopReason).toBe('aborted');
  });
});

describe('applyFetchedSelection', () => {
  const fresh = (modelId: string): CustomModelDef => ({ modelId, name: modelId, reasoning: false, image: false });
  const manual: CustomModelDef = { modelId: 'manual-only', name: 'manual-only', reasoning: true, image: false };

  it('imports Magpie capabilities and limits thinking to the reported levels', () => {
    const id = 'qwen-cn/deepseek-v4.1-flash';
    const remote = { id, reasoning: true, modalities: { input: ['text', 'image'] },
      supported_reasoning_levels: [{ effort: 'none' }, { effort: 'low' }, { effort: 'high' }, { effort: 'max' }] };
    const [model] = applyFetchedSelection([], [id], new Set([id]), [remote]);
    expect(model).toMatchObject({ reasoning: true, image: true });
    const runtime = toModel({ id: 'magpie', name: 'Magpie', baseUrl: magpieBaseUrl('openai-completions'), models: [] }, model);
    expect(getSupportedThinkingLevels(runtime)).toEqual(['off', 'low', 'high', 'max']);
    expect(runtime.thinkingLevelMap?.off).toBe('none');
  });

  it('uses Magpie display names and limits while preserving model IDs and user settings', () => {
    const id = 'qwen-cn/ZHIPU/GLM-5.4';
    const remote = {
      id, display_name: 'GLM-5.4', context_window: 1_000_000, max_output_tokens: 131_072,
      reasoning_levels: ['low', 'high', 'max'], modalities: { input: ['text', 'image'] }, tool_call: true,
    };
    const importModel = (existing: CustomModelDef[], entry = remote) => applyFetchedSelection(
      existing, [id], new Set([id]), [entry], magpieBaseUrl('openai-completions'),
    )[0];
    const fromCatalog = {
      modelId: id, name: 'GLM-5.4', contextWindow: 1_000_000, maxTokens: 131_072,
      reasoning: true, image: true, toolCalling: true,
    };
    expect(importModel([])).toMatchObject(fromCatalog);
    expect(importModel([fresh(id)])).toMatchObject(fromCatalog);
    const overrides = { name: 'My GLM', contextWindow: 32000, maxTokens: 0, toolCalling: false };
    expect(importModel([{ ...fresh(id), ...overrides }])).toMatchObject(overrides);
    const clearedLimits = { contextWindow: null, maxTokens: null };
    expect(importModel([{ ...fresh(id), ...clearedLimits }])).toMatchObject(clearedLimits);
    const noTools = { ...remote, tool_call: false };
    expect(importModel([], noTools).toolCalling).toBe(false);
    expect(importModel([{ ...fresh(id), toolCalling: true }], noTools).toolCalling).toBe(true);
  });

  it.each([
    ['qwen-cn/ZHIPU/GLM-5.4', 'GLM-5.4', 1_000_000, 131_072, true, ['low', 'high', 'max']],
    ['qwen-cn/stepfun/step-5', 'Step 5', 1_000_000, 65_536, true, ['low', 'medium', 'high', 'xhigh', 'max']],
    ['qwen-cn/stepfun/step-5-preview', 'Step 5 Preview', 1_000_000, 65_536, true, ['low', 'medium', 'high']],
    ['qwen-cn/antdigital/Ling-3.1-flash', 'Ling 3.1 Flash', 262_144, 32_768, false, ['none', 'low', 'medium', 'high']],
    ['qwen-cn/kimi-k3.1-pro', 'kimi-k3.1-pro', 1_048_576, 1_048_576, true, ['low', 'medium', 'high', 'max']],
    ['qwen-cn/kimi/kimi-k3.1-pro-highspeed', 'Kimi K3.1 Pro Highspeed', 1_048_576, 1_048_576, true, ['low', 'high', 'max']],
    ['qwen-cn/qwen4-max', 'Qwen4 Max', 256_000, 32_768, true, ['none', 'low', 'high', 'xhigh']],
    ['qwen-cn/qwen3.8-max', 'Qwen3.8 Max', 256_000, 32_768, false, ['low', 'medium', 'xhigh']],
  ] as const)('uses the declared Magpie capabilities for %s', (id, name, contextWindow, maxTokens, image, efforts) => {
    const baseUrl = magpieBaseUrl('openai-completions');
    const [definition] = applyFetchedSelection([], [id], new Set([id]), [{
      id, display_name: name, context_window: contextWindow, max_output_tokens: maxTokens, tool_call: true,
      modalities: { input: image ? ['text', 'image'] : ['text'] }, reasoning_levels: efforts,
    }], baseUrl);
    const model = toModel({ id: 'magpie', name: 'Magpie', baseUrl, models: [] }, definition);
    expect(model).toMatchObject({ id, name, contextWindow, maxTokens, input: image ? ['text', 'image'] : ['text'] });
    expect(definition.toolCalling).toBe(true);
    expect(supportsToolCalling(model)).toBe(true);
    expect(getSupportedThinkingLevels(model)).toEqual(efforts.map(level => level === 'none' ? 'off' : level));
  });

  it('models with reasoning: true and explicit empty reasoning_levels: [] disable custom effort sending', () => {
    const baseUrl = magpieBaseUrl('openai-completions');
    const id = 'qwen-cn/MiniMax/MiniMax-M3';
    const [definition] = applyFetchedSelection([], [id], new Set([id]), [{
      id, display_name: 'MiniMax-M3', reasoning: true, reasoning_levels: [], supported_reasoning_levels: [],
    }], baseUrl);
    const model = toModel({ id: 'magpie', name: 'Magpie', baseUrl, models: [] }, definition);
    expect(model.reasoning).toBe(true);
    expect(getSupportedThinkingLevels(model)).toEqual([]);
    expect((model.compat as { supportsReasoningEffort?: boolean } | undefined)?.supportsReasoningEffort).toBe(false);

    // 刷新已有模型时，若远端改为 reasoning: false 或空档位，清除过期旧映射（手动覆写除外）
    const stale: CustomModelDef = { modelId: id, name: 'MiniMax-M3', reasoning: true, thinkingLevelMap: { high: 'high' } };
    const [shrunk] = applyFetchedSelection([stale], [id], new Set([id]), [{ id, reasoning: true, reasoning_levels: [] }], baseUrl);
    expect(getSupportedThinkingLevels(toModel({ id: 'magpie', name: 'Magpie', baseUrl, models: [] }, shrunk))).toEqual([]);

    const [disabled] = applyFetchedSelection([stale], [id], new Set([id]), [{ id, reasoning: false }], baseUrl);
    expect(disabled.reasoning).toBe(false);
    expect(disabled.thinkingLevelMap).toBeUndefined();

    const overridden: CustomModelDef = { ...stale, capabilityOverrides: { reasoning: true } };
    const [kept] = applyFetchedSelection([overridden], [id], new Set([id]), [{ id, reasoning: false }], baseUrl);
    expect(kept.reasoning).toBe(true);
    expect(kept.thinkingLevelMap).toEqual({ high: 'high' });
  });

  it('refreshes legacy flags while preserving explicit user overrides', () => {
    const id = 'local-route';
    const legacy = { ...fresh(id), contextWindow: 32000 };
    const remote = [{ id, supported_parameters: ['reasoning'], architecture: { input_modalities: ['text', 'image'] } }];
    expect(applyFetchedSelection([legacy], [id], new Set([id]), remote)[0])
      .toMatchObject({ reasoning: true, image: true, contextWindow: 32000 });
    const overridden: CustomModelDef = { ...legacy, capabilityOverrides: { image: true } };
    expect(applyFetchedSelection([overridden], [id], new Set([id]), remote)[0])
      .toMatchObject({ reasoning: true, image: false });
  });

  it('honors declared false and leaves unknown aliases disabled', () => {
    const remote = [{ id: 'opaque-alias' }, { id: 'text-only', reasoning: false, modalities: { input: ['text', 'video'] } }];
    const ids = remote.map(({ id }) => id);
    expect(applyFetchedSelection([], ids, new Set(ids), remote)).toEqual(ids.map(fresh));
  });

  it('首次获取（列表为空）：只加入勾选的，以默认值补入，顺序跟随远端', () => {
    expect(applyFetchedSelection([], ['a', 'b', 'c'], new Set(['c', 'a']))).toEqual([fresh('a'), fresh('c')]);
  });

  it('首次获取一个都没勾 → 仍为空', () => {
    expect(applyFetchedSelection([], ['a', 'b'], new Set())).toEqual([]);
  });

  it('勾选的既有模型保留原配置（含「不支持工具调用」）', () => {
    const chatOnly: CustomModelDef = { ...configured, toolCalling: false };
    expect(applyFetchedSelection([chatOnly], ['gpt-x'], new Set(['gpt-x']))).toEqual([chatOnly]);
  });

  it('远端有但没勾的既有模型被移除', () => {
    expect(applyFetchedSelection([configured, fresh('b')], ['gpt-x', 'b'], new Set(['b']))).toEqual([fresh('b')]);
  });

  it('不在远端列表里的手动模型原样保留，哪怕什么都没勾', () => {
    expect(applyFetchedSelection([manual, configured], ['gpt-x'], new Set())).toEqual([manual]);
  });

  it('既有模型保持原顺序，新模型按远端顺序追加在后', () => {
    expect(
      applyFetchedSelection([fresh('z'), manual, configured], ['new2', 'gpt-x', 'z', 'new1'], new Set(['gpt-x', 'z', 'new1', 'new2'])),
    ).toEqual([fresh('z'), manual, configured, fresh('new2'), fresh('new1')]);
  });

  it('远端重复 id 只补入一次', () => {
    expect(applyFetchedSelection([], ['a', 'a'], new Set(['a']))).toEqual([fresh('a')]);
  });

  it('勾选集里不在远端列表的 id 被忽略', () => {
    expect(applyFetchedSelection([], ['a'], new Set(['a', 'ghost']))).toEqual([fresh('a')]);
  });
});

describe('toModel', () => {
  const cfg: CustomProviderConfig = { id: 'p', name: 'P', baseUrl: 'https://x/v1', models: [] };
  const m: CustomModelDef = { modelId: 'm', name: 'm', reasoning: false };

  it.each([
    ['ZHIPU/GLM-5.4', ['low', 'high', 'max'], 'low', { reasoning_effort: 'low' }],
    ['stepfun/step-5', ['low', 'medium', 'high'], 'medium', { reasoning_effort: 'medium' }],
    ['stepfun/step-5-preview', ['low', 'medium', 'high'], 'medium', { reasoning_effort: 'medium' }],
    ['antdigital/Ling-3.1-flash', ['off', 'high'], undefined, { enable_thinking: false }],
  ] as const)('serializes the direct DashScope thinking controls for %s', async (id, levels, reasoning, expected) => {
    const model = toModel({ ...cfg, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
      { ...m, modelId: id });
    expect(getSupportedThinkingLevels(model)).toEqual(levels);
    let body: Record<string, unknown> | undefined;
    await streamSimple(model, { messages: [{ role: 'user', content: 'Reply with OK.', timestamp: 1 }] }, {
      apiKey: 'fixture-key',
      reasoning,
      fetch: async (input, init) => {
        body = await new Request(input, init).json();
        return new Response('Unavailable', { status: 400 });
      },
    }).result();
    expect(body).toMatchObject({ model: id, ...expected });
    expect(body).not.toHaveProperty(reasoning ? 'enable_thinking' : 'reasoning_effort');
  });

  it.each([
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'stepfun/step-5'],
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'stepfun/step-5-preview'],
    [magpieBaseUrl('openai-completions'), 'qwen-cn/stepfun/step-5'],
    [magpieBaseUrl('openai-completions'), 'qwen-cn/stepfun/step-5-preview'],
  ])('includes Step reasoning history for %s / %s', async (baseUrl, id) => {
    const model = toModel({ ...cfg, baseUrl }, { ...m, modelId: id, reasoning: true });
    const previous = {
      role: 'assistant' as const, api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...model.cost, total: 0 } },
      stopReason: 'stop' as const, timestamp: 1,
    };
    let body: Record<string, unknown> | undefined;
    await streamSimple(model, { messages: [
      { ...previous, model: 'other-model', content: [{ type: 'text', text: 'Previous answer' }] },
      { ...previous, content: [
        { type: 'thinking', thinking: 'Step reasoning', thinkingSignature: 'reasoning_content' },
        { type: 'text', text: 'Step answer' },
      ] },
      { role: 'user', content: 'Continue.', timestamp: 2 },
    ] }, {
      apiKey: 'fixture-key',
      reasoning: 'low',
      fetch: async (input, init) => {
        body = await new Request(input, init).json();
        return new Response('Unavailable', { status: 400 });
      },
    }).result();
    expect(body).toMatchObject({ messages: [
      { role: 'assistant', content: 'Previous answer', reasoning_content: '' },
      { role: 'assistant', content: 'Step answer', reasoning_content: 'Step reasoning' },
      { role: 'user', content: 'Continue.' },
    ] });
  });

  it.each([
    'https://dashscope.aliyuncs.com/api/v1',
    'https://dashscope.aliyuncs.com/apps/anthropic',
    'https://dashscope.aliyuncs.com.example.net/compatible-mode/v1',
  ])('does not manage GLM thinking for %s', (baseUrl) => {
    const glm = toModel({ ...cfg, baseUrl }, { modelId: 'glm-5.3', name: 'GLM', reasoning: false });
    expect(glm.reasoning).toBe(false);
    expect(glm.thinkingLevelMap).toBeUndefined();
  });

  it('默认禁用 developer 角色并用 max_tokens 字段，避免第三方端点不兼容 (#46 #57 #54)', () => {
    const expected = { supportsDeveloperRole: false, maxTokensField: 'max_tokens' };
    expect(toModel(cfg, m).compat).toEqual(expected);
    expect(toModel(cfg, { ...m, reasoning: true }).compat).toEqual(expected);
  });

  it('provider 有 headers → 并入 model.headers', () => {
    expect(toModel({ ...cfg, headers: { 'X-A': '1' } }, m).headers).toEqual({ 'X-A': '1' });
  });

  it('无 headers / 空 headers → model 不带 headers', () => {
    expect(toModel(cfg, m).headers).toBeUndefined();
    expect(toModel({ ...cfg, headers: {} }, m).headers).toBeUndefined();
  });
});

describe('supportsToolCalling', () => {
  const cfg: CustomProviderConfig = { id: 'p', name: 'P', baseUrl: 'https://x/v1', models: [] };
  const m: CustomModelDef = { modelId: 'm', name: 'm', reasoning: false };

  it('自定义模型缺省 / 显式开启都支持工具调用', () => {
    expect(supportsToolCalling(toModel(cfg, m))).toBe(true);
    expect(supportsToolCalling(toModel(cfg, { ...m, toolCalling: true }))).toBe(true);
  });

  it('关闭后不支持，且标记在展开复制后仍保留', () => {
    const model = toModel(cfg, { ...m, toolCalling: false });
    expect(supportsToolCalling(model)).toBe(false);
    expect(supportsToolCalling({ ...model })).toBe(false);
  });

  it('内置模型一律支持', () => {
    const builtin = getBuiltinModels('anthropic');
    expect(builtin.length).toBeGreaterThan(0);
    expect(builtin.every(supportsToolCalling)).toBe(true);
  });
});
