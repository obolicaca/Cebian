import { describe, it, expect } from 'vitest';
import { getBuiltinModels, type BuiltinProvider } from '@earendil-works/pi-ai/providers/all';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { Api, Model } from '@earendil-works/pi-ai';
import { resolveModel } from '@/lib/providers/resolve-model';
import { customProviderKey } from '@/lib/providers/custom-models';
import { readMagpieThinking, upsertMagpieSnapshot, type MagpieThinkingCatalog } from '@/lib/providers/magpie-thinking';
import { NO_DECLARED_THINKING_LEVELS } from '@/lib/providers/model-capabilities';
import { clampChatThinkingLevel, getChatThinkingLevels } from '@/lib/providers/thinking-levels';
import type {
  ProviderCredentials,
  CustomProviderConfig,
  OAuthCredential,
} from '@/lib/persistence/storage';

const NO_CREDS: ProviderCredentials = {};
const NO_CUSTOM: CustomProviderConfig[] = [];

/** 从 pi-ai 真实目录里取某 provider 的第一个 modelId；目录为空则返回 undefined，
 *  让对应用例跳过断言（避免随 pi-ai 版本演进而脆断）。 */
function firstModelId(provider: BuiltinProvider): string | undefined {
  try {
    const models = getBuiltinModels(provider) as Model<Api>[];
    return models[0]?.id;
  } catch {
    return undefined;
  }
}

const customConfig: CustomProviderConfig = {
  id: 'acme',
  name: 'Acme',
  baseUrl: 'https://acme.example/v1',
  models: [
    { modelId: 'acme-fast', name: 'Acme Fast', reasoning: false },
    { modelId: 'acme-think', name: 'Acme Think', reasoning: true },
  ],
};

describe('resolveModel — custom provider', () => {
  it('解析自定义模型并保留其 id / reasoning', () => {
    const key = customProviderKey('acme');
    const model = resolveModel({ provider: key, modelId: 'acme-think' }, NO_CREDS, [customConfig]);
    expect(model).not.toBeNull();
    expect(model!.id).toBe('acme-think');
    expect(model!.reasoning).toBe(true);
  });

  it('自定义 provider 下未知 modelId → null', () => {
    const key = customProviderKey('acme');
    expect(resolveModel({ provider: key, modelId: 'nope' }, NO_CREDS, [customConfig])).toBeNull();
  });

  it('自定义 provider 未在列表中 → null', () => {
    const key = customProviderKey('ghost');
    expect(resolveModel({ provider: key, modelId: 'x' }, NO_CREDS, [customConfig])).toBeNull();
  });

  it('自定义 provider 不触发 openrouter / copilot 特例（无注入头）', () => {
    const key = customProviderKey('acme');
    const model = resolveModel({ provider: key, modelId: 'acme-fast' }, NO_CREDS, [customConfig]);
    expect(model!.headers?.['HTTP-Referer']).toBeUndefined();
  });
});

describe('resolveModel — Magpie thinking catalog', () => {
  const url = 'http://127.0.0.1:3425/v1';
  const config: CustomProviderConfig = {
    ...customConfig, name: 'Magpie', baseUrl: url, models: [
      { modelId: 'vendor/NewModel', name: 'New Model', reasoning: true },
      { modelId: 'vendor/OtherModel', name: 'Other Model', reasoning: true, thinkingLevelMap: { max: 'max' } },
      { modelId: 'vendor/DefaultModel', name: 'Default Model', reasoning: false },
    ],
  };
  const catalog = { fetchedAt: 1, models: readMagpieThinking([
    { id: 'vendor/NewModel', reasoning_levels: [], supported_reasoning_levels: [{ effort: 'none' }, { effort: 'High' }] },
    { id: 'vendor/OtherModel', reasoning: false },
    { id: 'vendor/DefaultModel', reasoning: true, reasoning_levels: [] },
  ]) };
  const resolve = (modelId: string, provider = config, snapshot: MagpieThinkingCatalog | null = catalog) =>
    resolveModel({ provider: customProviderKey(config.id), modelId }, NO_CREDS, [provider], snapshot)!;

  it('applies exact per-model levels from the catalog to previously saved models', () => {
    const model = resolve('vendor/NewModel');
    expect(getSupportedThinkingLevels(model)).toEqual(['off', 'high']);
    expect(model.thinkingLevelMap?.off).toBe('none');
    expect(resolve('vendor/OtherModel').reasoning).toBe(false);
  });

  it('uses service defaults for unknown levels and ignores snapshots from another endpoint', () => {
    expect(getSupportedThinkingLevels(resolve('vendor/NewModel', config, null))).toEqual([]);
    expect(resolve('vendor/DefaultModel').reasoning).toBe(true);
    expect(getSupportedThinkingLevels(resolve('vendor/DefaultModel'))).toEqual([]);
    const changed = { ...config, baseUrl: 'https://magpie.example/v1', magpieProtocol: 'openai-completions' as const };
    expect(getSupportedThinkingLevels(resolve('vendor/NewModel', changed))).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
    expect(resolve('vendor/OtherModel', changed).thinkingLevelMap?.max).toBe('max');
  });

  it('preserves explicit user overrides', () => {
    const model = { ...config.models[0], reasoning: false, capabilityOverrides: { reasoning: true as const } };
    expect(resolve(model.modelId, { ...config, models: [model] }).reasoning).toBe(false);
  });

  it('keeps ordinary preferences on ordinary tiers when the catalog also declares Ultra', () => {
    const modelId = 'vendor/NewModel';
    const snapshot = { fetchedAt: 1, models: readMagpieThinking([{ id: modelId, reasoning_levels: ['low', 'ultra'] }]) };
    const model = resolve(modelId, config, snapshot);
    expect(clampChatThinkingLevel(model, 'medium')).toBe('low');
    expect(clampChatThinkingLevel(model, 'max')).toBe('low');
    expect(clampChatThinkingLevel(model, 'ultra')).toBe('ultra');
    const ultraOnly = { fetchedAt: 1, models: readMagpieThinking([{ id: modelId, reasoning_levels: ['ultra'] }]) };
    expect(clampChatThinkingLevel(resolve(modelId, config, ultraOnly), 'medium')).toBe('ultra');
  });

  it('supports custom Magpie URLs and multiple protocols with per-endpoint snapshot isolation', () => {
    const customUrl = 'https://magpie.example/v1';
    const customMagpie: CustomProviderConfig = {
      ...config,
      baseUrl: customUrl,
      magpieProtocol: 'anthropic-messages',
      models: [
        { modelId: 'vendor/NewModel', name: 'New Model', reasoning: true },
        { modelId: 'qwen-cn/qwen4-max', name: 'Qwen4 Max', reasoning: true },
        { modelId: 'qwen-cn/glm-5.4', name: 'GLM-5.4', reasoning: true },
        { modelId: 'qwen-cn/qwen3.8-max', name: 'Qwen3.8 Max', reasoning: true },
        { modelId: 'qwen-cn/MiniMax/MiniMax-M3', name: 'MiniMax-M3', reasoning: true },
      ],
    };
    const multiCatalog = upsertMagpieSnapshot(catalog, customUrl, {
      fetchedAt: 2,
      models: readMagpieThinking([
        { id: 'vendor/NewModel', reasoning: true, reasoning_levels: ['low', 'max'] },
        { id: 'qwen-cn/qwen4-max', reasoning: true, reasoning_levels: ['none', 'low', 'high', 'xhigh'] },
        { id: 'qwen-cn/glm-5.4', reasoning: true, reasoning_levels: ['low', 'high', 'max'] },
        { id: 'qwen-cn/qwen3.8-max', reasoning: true, reasoning_levels: ['low', 'medium', 'xhigh'] },
        { id: 'qwen-cn/MiniMax/MiniMax-M3', reasoning: true, reasoning_levels: [] },
      ]),
    });

    // 同名模型在不同端点下各自命中对应快照，互不串用
    expect(getChatThinkingLevels(resolve('vendor/NewModel', config, multiCatalog))).toEqual(['off', 'high']);
    expect(getChatThinkingLevels(resolve('vendor/NewModel', customMagpie, multiCatalog))).toEqual(['low', 'max']);

    // Google GenAI 协议的 /v1beta 路径归一化到同一目录键
    const geminiMagpie: CustomProviderConfig = {
      ...customMagpie,
      baseUrl: 'https://magpie.example/v1beta',
      magpieProtocol: 'google-generative-ai',
    };
    expect(getChatThinkingLevels(resolve('qwen-cn/qwen4-max', geminiMagpie, multiCatalog))).toEqual(['off', 'low', 'high', 'xhigh']);

    const qwen4 = resolve('qwen-cn/qwen4-max', customMagpie, multiCatalog);
    expect(getChatThinkingLevels(qwen4)).toEqual(['off', 'low', 'high', 'xhigh']);
    expect(clampChatThinkingLevel(qwen4, 'medium')).toBe('high');

    const glm54 = resolve('qwen-cn/glm-5.4', customMagpie, multiCatalog);
    expect(getChatThinkingLevels(glm54)).toEqual(['low', 'high', 'max']);
    expect(clampChatThinkingLevel(glm54, 'medium')).toBe('high');
    expect(clampChatThinkingLevel(glm54, 'off')).toBe('low');

    const qwen38 = resolve('qwen-cn/qwen3.8-max', customMagpie, multiCatalog);
    expect(getChatThinkingLevels(qwen38)).toEqual(['low', 'medium', 'xhigh']);
    expect(clampChatThinkingLevel(qwen38, 'high')).toBe('xhigh');

    const m3 = resolve('qwen-cn/MiniMax/MiniMax-M3', customMagpie, multiCatalog);
    expect(getChatThinkingLevels(m3)).toEqual([]);
    expect(clampChatThinkingLevel(m3, 'medium')).toBe('off');
  });

  it('restores supportsReasoningEffort when catalog upgrades a previously empty-level model', () => {
    const provider: CustomProviderConfig = {
      ...config,
      models: [{
        modelId: 'vendor/Upgraded',
        name: 'Upgraded',
        reasoning: true,
        thinkingLevelMap: NO_DECLARED_THINKING_LEVELS,
      }],
    };
    const snapshot: MagpieThinkingCatalog = {
      fetchedAt: 1,
      models: readMagpieThinking([{ id: 'vendor/Upgraded', reasoning: true, reasoning_levels: ['low', 'high'] }]),
    };
    const model = resolve('vendor/Upgraded', provider, snapshot);
    expect(getSupportedThinkingLevels(model)).toEqual(['low', 'high']);
    expect((model.compat as { supportsReasoningEffort?: boolean } | undefined)?.supportsReasoningEffort).toBeUndefined();
  });
});

describe('resolveModel — built-in provider', () => {
  it('未知内置 provider → null', () => {
    expect(resolveModel({ provider: 'definitely-not-a-provider', modelId: 'x' }, NO_CREDS, NO_CUSTOM)).toBeNull();
  });

  it('已知 provider 下未知 modelId → null', () => {
    const id = firstModelId('openai');
    if (!id) return; // 目录为空则跳过
    expect(resolveModel({ provider: 'openai', modelId: '__no_such_model__' }, NO_CREDS, NO_CUSTOM)).toBeNull();
  });

  it('openrouter 注入 Cebian 归因头', () => {
    const id = firstModelId('openrouter');
    if (!id) return;
    const model = resolveModel({ provider: 'openrouter', modelId: id }, NO_CREDS, NO_CUSTOM);
    expect(model).not.toBeNull();
    expect(model!.headers?.['HTTP-Referer']).toBe('https://cebian.catcat.work');
    expect(model!.headers?.['X-Title']).toBe('Cebian');
  });

  it('非 openrouter provider 不注入归因头', () => {
    const id = firstModelId('openai');
    if (!id) return;
    const model = resolveModel({ provider: 'openai', modelId: id }, NO_CREDS, NO_CUSTOM);
    expect(model).not.toBeNull();
    expect(model!.headers?.['HTTP-Referer']).toBeUndefined();
  });
});

describe('resolveModel — github-copilot baseUrl', () => {
  it('OAuth 凭据存在时覆盖 baseUrl', () => {
    const id = firstModelId('github-copilot');
    if (!id) return;
    const cred: OAuthCredential = {
      authType: 'oauth',
      accessToken: 'tok_xxx',
      verified: true,
    };
    const creds: ProviderCredentials = { 'github-copilot': cred };
    const model = resolveModel({ provider: 'github-copilot', modelId: id }, creds, NO_CUSTOM);
    expect(model).not.toBeNull();
    expect(typeof model!.baseUrl).toBe('string');
    expect(model!.baseUrl!.length).toBeGreaterThan(0);
  });
});
