import type { Api, Model } from '@earendil-works/pi-ai';
import { getBuiltinModels, getBuiltinProviders, type BuiltinProvider } from '@earendil-works/pi-ai/providers/all';
import type { CustomModelDef, ThinkingLevel } from '@/lib/persistence/storage';
import { dashScopeThinkingProfile } from './dashscope-models';

type Levels = NonNullable<Model<Api>['thinkingLevelMap']>;
const LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export type ModelCapabilities = Partial<Pick<CustomModelDef, 'reasoning' | 'image' | 'thinkingLevelMap'>>;
export type RemoteModelEntry = Record<string, unknown> & { id: string; owned_by?: string };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function firstBoolean(...values: unknown[]): boolean | undefined {
  return values.find((value): value is boolean => typeof value === 'boolean');
}

function declaredLevels(entry: Record<string, unknown>): Levels | undefined {
  const levels: Levels = {};
  const supported = new Set(list(entry.reasoning_levels ?? entry.supported_reasoning_levels)
    .map(value => typeof value === 'string' ? value : record(value).effort));
  const mapping = record(entry.thinkingLevelMap ?? entry.thinking_level_map);
  for (const level of LEVELS) {
    const mapped = Object.hasOwn(mapping, level) ? mapping[level] : undefined;
    if (mapped === null || typeof mapped === 'string' && /^[a-z0-9_-]{1,32}$/i.test(mapped)) {
      levels[level] = mapped;
    } else if (level === 'off' && supported.has('none')) {
      levels.off = 'none';
    } else if (supported.has(level)) {
      if (level === 'off') levels.off = 'none';
      else levels[level] = level;
    }
  }
  if (!Object.keys(levels).some(level => typeof levels[level as ThinkingLevel] === 'string')) return;
  for (const level of LEVELS) if (!Object.hasOwn(levels, level)) levels[level] = null;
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
  const map = declaredLevels(entry);
  const reasoning = firstBoolean(entry.reasoning, entry.supports_reasoning, capabilities.reasoning, details.supports_reasoning)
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
