import type { Api, Model } from '@earendil-works/pi-ai';
import type { CustomProviderConfig, CustomModelDef } from '@/lib/persistence/storage';
import { t } from '@/lib/i18n';
import { dashScopeThinkingProfile, GLM_53_LEVELS } from './dashscope-models';
import { BAILIAN_ID, bailianConfig } from './bailian';
import { magpieProtocol, readMagpieModelDetails } from './magpie';
import { hasDeclaredThinkingLevels, readModelCapabilities, type RemoteModelEntry } from './model-capabilities';
import { applyMagpieThinking, type MagpieThinkingCatalog } from './magpie-thinking';

/** Prefix used to distinguish custom providers from built-in ones */
export const CUSTOM_PREFIX = 'custom:';

/** Build a provider key for storage (e.g. "custom:deepseek") */
export function customProviderKey(id: string): string {
  return `${CUSTOM_PREFIX}${id}`;
}

/** Check if a provider key is a custom provider */
export function isCustomProvider(provider: string): boolean {
  return provider.startsWith(CUSTOM_PREFIX);
}

/** Extract the custom provider id from a provider key */
export function customProviderId(provider: string): string {
  return provider.slice(CUSTOM_PREFIX.length);
}

export const DEFAULT_CONTEXT_WINDOW = 128000;
export const DEFAULT_MAX_TOKENS = 0;

/** Convert a CustomProviderConfig + CustomModelDef into a pi-ai Model object */
export function toModel(config: CustomProviderConfig, model: CustomModelDef): Model<Api> {
  if (config.id === BAILIAN_ID) config = bailianConfig(config.models);
  const api = magpieProtocol(config.protocol ?? config.magpieProtocol);
  const thinking = api === 'openai-completions' ? dashScopeThinkingProfile(config.baseUrl, model.modelId) : undefined;
  // pi-ai passes a custom Gemini URL to Google GenAI with version inference disabled.
  const baseUrl = api === 'google-generative-ai'
    ? config.baseUrl.replace(/\/+$/, '').replace(/\/v1(?:beta)?$/, '') + '/v1beta'
    : config.baseUrl;
  const base: Model<Api> = {
    id: model.modelId,
    name: model.name,
    api,
    provider: customProviderKey(config.id),
    baseUrl,
    reasoning: Boolean(thinking) || model.reasoning,
    input: (model.image ? ['text', 'image'] : ['text']) as ('text' | 'image')[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: (model.maxTokens || thinking?.defaultMaxTokens) ?? (api === 'anthropic-messages' ? 4096 : DEFAULT_MAX_TOKENS),
    // 自定义端点面向第三方 OpenAI 兼容 API，pi-ai 对未知 host 的默认值按 OpenAI 本家倾斜，
    // 这里逐项纠偏；getCompat 按字段覆盖，未列出的项不影响自动探测：
    // - supportsDeveloperRole: developer 角色只有 OpenAI 及其严格镜像认识（OpenAI 收到
    //   system 会自动为推理模型转换），第三方普遍直接 400，一律用 system (#46 #57)。
    //   pi-ai 1.6.0 起默认也只对 api.openai.com 发 developer，这里仍显式写死，指向
    //   OpenAI 官方地址的自定义端点同样走 system
    // - maxTokensField: 第三方普遍只认原始的 max_tokens，发 max_completion_tokens 会被
    //   静默忽略，导致「最大输出」设置不生效、被服务端默认上限截断 (#54)
    ...(api === 'openai-completions' ? {
      compat: {
        supportsDeveloperRole: false,
        maxTokensField: 'max_tokens',
        ...(/^qwen-cn\/stepfun\/step-5(?:-preview)?$/i.test(model.modelId) && { requiresReasoningContentOnAssistantMessages: true }),
      },
    } : {}),
  };
  if (thinking) {
    base.thinkingLevelMap = thinking.levels;
    base.compat = { ...base.compat, ...thinking.compat };
    if (thinking.samplingParams) base.samplingParams = thinking.samplingParams;
    if (thinking.samplingParamsByThinkingLevel) base.samplingParamsByThinkingLevel = thinking.samplingParamsByThinkingLevel;
  } else if (api === 'openai-completions' && model.reasoning && /^(?:z-ai\/)?glm-5\.3-prime$/i.test(model.modelId)) {
    base.thinkingLevelMap = GLM_53_LEVELS;
  } else if (config.id === BAILIAN_ID && model.reasoning) {
    // 新推理模型尚无已验证的思考参数，使用服务端默认行为。
    base.thinkingLevelMap = { off: null, minimal: null, low: null, medium: null, xhigh: null, max: null };
    base.compat = { ...base.compat, supportsReasoningEffort: false };
  }
  if (config.id === BAILIAN_ID && /^qwen[\d.]+-omni-/i.test(model.modelId)) {
    base.samplingParams = { ...base.samplingParams, modalities: ['text'] };
  }
  if (model.thinkingLevelMap) {
    base.thinkingLevelMap = model.thinkingLevelMap;
    if (api === 'openai-completions' && !hasDeclaredThinkingLevels(model.thinkingLevelMap)) {
      base.compat = { ...base.compat, supportsReasoningEffort: false };
    }
  }
  if (model.capabilityOverrides?.reasoning) base.reasoning = model.reasoning;
  // 用户自定义请求头并进 model.headers（pi-ai 会合并进请求头）；仅非空时附加
  if (config.headers && Object.keys(config.headers).length > 0) {
    base.headers = config.headers;
  }
  // pi 的 Model 没有「是否支持工具」的字段，这里挂一个 Cebian 自己的标记，由
  // supportsToolCalling 读取。Model 对象只在内存里按引用传递，不持久化也不广播。
  if (model.toolCalling === false) Object.assign(base, { toolCalling: false });
  return base;
}

/** 模型能否调用工具。只有自定义模型可能关掉；内置模型一律支持。 */
export function supportsToolCalling(model: Model<Api>): boolean {
  return (model as { toolCalling?: boolean }).toolCalling !== false;
}

export function getCustomModels(config: CustomProviderConfig): Model<Api>[] {
  return config.models.map(m => toModel(config, m));
}

/**
 * 「自动获取」后按用户在弹窗里的勾选更新模型列表：
 * - 远端列表里的模型以勾选为准，没勾的移除。勾上的更新未手动覆盖的推理和视觉能力，
 *   Magpie 同时补齐缺失的 Token 上限及工具能力；
 * - 不在远端列表里的既有模型（手动添加的，很多服务商的 `/models` 列不全）原样保留；
 * - 既有模型保持原顺序，新补入的按远端顺序追加；远端重复 id 只取首个。
 *
 * `selectedIds` 里不在远端列表中的 id 会被忽略：只能从远端列表里勾选。
 */
export function applyFetchedSelection(
  existing: CustomModelDef[],
  remoteIds: string[],
  selectedIds: ReadonlySet<string>,
  entries: readonly RemoteModelEntry[] = [],
  baseUrl = '',
): CustomModelDef[] {
  const remote = new Set(remoteIds);
  const metadata = new Map(entries.map(entry => [entry.id, entry]));
  const kept = existing.filter(m => !remote.has(m.modelId) || selectedIds.has(m.modelId)).map(model => {
    const entry = metadata.get(model.modelId);
    if (!entry) return model;
    const caps = readModelCapabilities(entry, baseUrl);
    const details = readMagpieModelDetails(entry);
    const contextWindow = model.contextWindow === undefined ? details?.contextWindow : model.contextWindow;
    const maxTokens = model.maxTokens === undefined ? details?.maxTokens : model.maxTokens;
    const toolCalling = model.toolCalling ?? details?.toolCalling;
    const nextReasoning = model.capabilityOverrides?.reasoning ? model.reasoning : caps.reasoning ?? model.reasoning;
    const nextThinkingLevelMap = model.capabilityOverrides?.reasoning
      ? model.thinkingLevelMap
      : nextReasoning === false
        ? undefined
        : caps.thinkingLevelMap ?? model.thinkingLevelMap;
    return {
      ...model,
      name: model.name === model.modelId ? details?.name ?? model.name : model.name,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(toolCalling !== undefined ? { toolCalling } : {}),
      reasoning: nextReasoning,
      image: model.capabilityOverrides?.image ? model.image : caps.image ?? model.image,
      ...(nextThinkingLevelMap ? { thinkingLevelMap: nextThinkingLevelMap } : { thinkingLevelMap: undefined }),
    };
  });
  const present = new Set(kept.map(m => m.modelId));
  const added: CustomModelDef[] = [];
  for (const id of remote) {
    if (!selectedIds.has(id) || present.has(id)) continue;
    present.add(id);
    const entry = metadata.get(id);
    added.push({
      modelId: id,
      name: id,
      reasoning: false,
      image: false,
      ...(entry && readModelCapabilities(entry, baseUrl)),
      ...(entry && readMagpieModelDetails(entry)),
    });
  }
  return [...kept, ...added];
}

/** Find a custom provider config by provider key (e.g. "custom:deepseek") */
export function findCustomProvider(
  providers: CustomProviderConfig[],
  providerKey: string,
): CustomProviderConfig | undefined {
  if (!isCustomProvider(providerKey)) return undefined;
  const id = customProviderId(providerKey);
  return providers.find(p => p.id === id);
}

/** Find a specific model from custom providers */
export function findCustomModel(
  providers: CustomProviderConfig[],
  providerKey: string,
  modelId: string,
  thinkingCatalog: MagpieThinkingCatalog | null = null,
): Model<Api> | undefined {
  const config = findCustomProvider(providers, providerKey);
  if (!config) return undefined;
  const md = config.models.find(m => m.modelId === modelId);
  return md ? applyMagpieThinking(toModel(config, md), config, md, thinkingCatalog) : undefined;
}

/** Fetch available models from an OpenAI-compatible /v1/models endpoint */
export async function fetchRemoteModels(
  baseUrl: string,
  apiKey: string,
  headers?: Record<string, string>,
  request?: Pick<RequestInit, 'redirect' | 'signal'>,
): Promise<RemoteModelEntry[]> {
  // Validate URL format
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(t('errors.network.invalidUrl'));
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(t('errors.network.unsupportedScheme'));
  }

  const url = `${parsed.toString().replace(/\/+$/, '')}/models`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    // 与运行时一致（apiKey 优先）：先铺自定义 header，apiKey 非空时再用它覆盖 authorization。
    // key 统一小写（headerRowsToRecord 输出即小写），避免 Authorization/authorization 大小写重复
    const requestHeaders: Record<string, string> = { ...(headers ?? {}) };
    if (apiKey) requestHeaders['authorization'] = `Bearer ${apiKey}`;
    const res = await fetch(url, {
      headers: requestHeaders,
      redirect: request?.redirect,
      signal: request?.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal,
    });

    if (!res.ok) {
      throw new Error(t('errors.network.requestFailed', [res.status]));
    }

    const data = await res.json();
    const catalog = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models)
      ? data.models.map((entry: RemoteModelEntry & { slug?: string }) => ({ ...entry, id: entry?.id ?? entry?.slug }))
      : [];
    return catalog.filter((entry: unknown): entry is RemoteModelEntry => (
      typeof entry === 'object' && entry !== null && 'id' in entry &&
      typeof entry.id === 'string' && Boolean(entry.id.trim())
    ));
  } finally {
    clearTimeout(timeoutId);
  }
}
