import type { Api, Model } from '@earendil-works/pi-ai';
import { getBuiltinModels, getBuiltinProviders, type BuiltinProvider } from '@earendil-works/pi-ai/providers/all';
import type { CustomModelDef } from '@/lib/persistence/storage';
import { dashScopeThinkingProfile } from './dashscope-models';
import { THINKING_LEVELS, type ThinkingLevelMap } from './thinking-levels';

export type ModelCapabilities = Partial<Pick<CustomModelDef, 'reasoning' | 'image' | 'thinkingLevelMap'>>;
export type RemoteModelEntry = Record<string, unknown> & { id: string; owned_by?: string };

/** 模型支持推理但服务端不接受任何自定义思考档位（沿用服务端默认值）。 */
export const NO_DECLARED_THINKING_LEVELS: ThinkingLevelMap = {
  off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null, ultra: null,
};

/** 档位映射中是否至少启用了一个可发送给服务端的思考档位。 */
export function hasDeclaredThinkingLevels(map: ThinkingLevelMap | undefined): boolean {
  return Boolean(map && Object.values(map).some(level => typeof level === 'string'));
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function firstBoolean(...values: unknown[]): boolean | undefined {
  return values.find((value): value is boolean => typeof value === 'boolean');
}

function declaredReasoning(entry: RemoteModelEntry): boolean | undefined {
  return firstBoolean(
    entry.reasoning,
    entry.supports_reasoning,
    record(entry.capabilities).reasoning,
    record(entry.model_info).supports_reasoning,
  );
}

export function declaredThinkingLevels(entry: RemoteModelEntry): ThinkingLevelMap | undefined {
  const levels: ThinkingLevelMap = {};
  const hasExplicitList = Array.isArray(entry.reasoning_levels) || Array.isArray(entry.supported_reasoning_levels);
  const supported = new Set([...list(entry.reasoning_levels), ...list(entry.supported_reasoning_levels)]
    .map(value => typeof value === 'string' ? value : record(value).effort)
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.trim().toLowerCase()));
  const mapping = record(entry.thinkingLevelMap ?? entry.thinking_level_map);
  for (const level of THINKING_LEVELS) {
    const mapped = Object.hasOwn(mapping, level) ? mapping[level] : undefined;
    if (mapped === null || typeof mapped === 'string' && /^[a-z0-9_-]{1,32}$/i.test(mapped)) {
      levels[level] = mapped;
    } else if (level === 'off' && supported.has('none')) {
      levels.off = 'none';
    } else if (supported.has(level)) levels[level] = level;
  }
  if (!hasDeclaredThinkingLevels(levels)) {
    // 远端显式声明了空数组（如 reasoning: true, reasoning_levels: []）时，明确标记为无自定义档位，
    // 避免落回 SDK 默认档位或保留已过期的旧映射。
    return hasExplicitList && declaredReasoning(entry) === true ? { ...NO_DECLARED_THINKING_LEVELS } : undefined;
  }
  for (const level of THINKING_LEVELS) if (!Object.hasOwn(levels, level)) levels[level] = null;
  return levels;
}

let builtins: Map<string, Model<Api>[]> | undefined;

function builtinModel(entry: RemoteModelEntry): Model<Api> | undefined {
  if (!builtins) {
    builtins = new Map();
    for (const provider of getBuiltinProviders()) {
      for (const model of getBuiltinModels(provider) as Model<Api>[]) {
        const key = model.id.toLowerCase();
        const matches = builtins.get(key) ?? [];
        matches.push(model);
        builtins.set(key, matches);
      }
    }
  }
  const id = entry.id.toLowerCase();
  const exact = builtins.get(id) ?? [];
  const slash = id.indexOf('/');
  const namespace = slash > 0 ? id.slice(0, slash) : undefined;
  const providers = [entry.owned_by, namespace].filter((value): value is BuiltinProvider => typeof value === 'string');
  const matches = exact.length ? exact : providers.length && slash > 0 ? builtins.get(id.slice(slash + 1)) ?? [] : [];
  return matches.find(model => providers.some(provider => provider === model.provider)) ??
    (exact.length && exact.every(model =>
      model.reasoning === exact[0].reasoning && model.input.includes('image') === exact[0].input.includes('image') &&
      JSON.stringify(model.thinkingLevelMap) === JSON.stringify(exact[0].thinkingLevelMap)) ? exact[0] : undefined);
}

export function readModelCapabilities(entry: RemoteModelEntry, baseUrl = ''): ModelCapabilities {
  const capabilities = record(entry.capabilities);
  const details = record(entry.model_info);
  const model = builtinModel(entry);
  const dashScope = dashScopeThinkingProfile(baseUrl, entry.id);
  const inputs = [
    record(entry.modalities).input, record(entry.architecture).input_modalities,
    entry.input_modalities, entry.input, record(entry.inference_metadata).request_modality,
  ].find(value => Array.isArray(value) && value.length > 0);
  const features = [...list(entry.capabilities), ...list(entry.supported_parameters)];
  const map = declaredThinkingLevels(entry);
  const reasoning = declaredReasoning(entry)
    ?? (map || dashScope || features.some(value => value === 'reasoning' || value === 'Reasoning' || value === 'reasoning_effort')
      ? true : model?.reasoning);
  const image = firstBoolean(entry.image, entry.supports_vision, entry.supports_image_input,
    capabilities.image, capabilities.vision, details.supports_vision) ??
    (Array.isArray(inputs) ? inputs.some(value => typeof value === 'string' && value.toLowerCase() === 'image')
      : model?.input.includes('image'));
  const thinkingLevelMap = map ?? dashScope?.levels ?? model?.thinkingLevelMap;
  return {
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(image !== undefined ? { image } : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
  };
}
