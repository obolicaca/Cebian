import type { Api, Model } from '@earendil-works/pi-ai';
import type { CustomModelDef, CustomProviderConfig } from '@/lib/persistence/storage';
import { isMagpieDefaultUrl, isMagpieProvider, magpieCatalogBaseUrl } from './magpie';
import {
  NO_DECLARED_THINKING_LEVELS,
  declaredThinkingLevels,
  hasDeclaredThinkingLevels,
  type RemoteModelEntry,
} from './model-capabilities';
import type { ThinkingLevelMap } from './thinking-levels';

type CatalogThinking = { id: string; reasoning?: boolean; levels?: ThinkingLevelMap };

export interface MagpieThinkingSnapshot {
  fetchedAt: number;
  models: CatalogThinking[];
}

export interface MagpieThinkingCatalog {
  /** 默认本机（127.0.0.1:3425/v1）快照字段，保持与既有 session 缓存结构兼容。 */
  fetchedAt: number;
  models: CatalogThinking[];
  /** 按规范化目录 URL 隔离的多端点快照，兼容自定义 Magpie 地址且不跨端点串用。 */
  byUrl?: Record<string, MagpieThinkingSnapshot>;
}

export const REFRESH_MAGPIE_THINKING = 'cebian:refresh-magpie-thinking';
export const MAGPIE_THINKING_RETRY_DELAY = 15_000;

/** 当前提供商是否走 Magpie 思考档位自动同步（覆盖默认本机、自定义地址与全部 Magpie 协议）。 */
export function usesMagpieThinking(config: CustomProviderConfig): boolean {
  return isMagpieProvider(config);
}

export function readMagpieThinking(entries: RemoteModelEntry[]): CatalogThinking[] {
  return entries.map(entry => {
    if (entry.reasoning === false) return { id: entry.id, reasoning: false };
    const levels = declaredThinkingLevels(entry);
    const hasLevels = hasDeclaredThinkingLevels(levels);
    return {
      id: entry.id,
      reasoning: hasLevels ? true : entry.reasoning === true ? true : undefined,
      levels: hasLevels ? levels : undefined,
    };
  });
}

/** 按目录 URL 查找匹配的思考档位快照；旧格式单快照仅匹配默认本机 Magpie 地址。 */
export function lookupMagpieSnapshot(
  catalog: MagpieThinkingCatalog | null,
  baseUrl: string,
): MagpieThinkingSnapshot | undefined {
  if (!catalog) return undefined;
  const key = magpieCatalogBaseUrl(baseUrl);
  const scoped = catalog.byUrl?.[key];
  if (scoped) return scoped;
  if (isMagpieDefaultUrl(baseUrl) && Array.isArray(catalog.models)) {
    return { fetchedAt: catalog.fetchedAt ?? 0, models: catalog.models };
  }
  return undefined;
}

/** 写入指定目录 URL 的快照，同时为默认本机 Magpie 同步顶层字段以保持旧格式读取兼容。 */
export function upsertMagpieSnapshot(
  catalog: MagpieThinkingCatalog | null,
  baseUrl: string,
  snapshot: MagpieThinkingSnapshot,
): MagpieThinkingCatalog {
  const key = magpieCatalogBaseUrl(baseUrl);
  const isDefault = isMagpieDefaultUrl(baseUrl);
  return {
    fetchedAt: isDefault ? snapshot.fetchedAt : (catalog?.fetchedAt ?? 0),
    models: isDefault ? snapshot.models : (catalog?.models ?? []),
    byUrl: { ...(catalog?.byUrl ?? {}), [key]: snapshot },
  };
}

function disableReasoningEffortCompat(model: Model<Api>): Model<Api> {
  return model.api === 'openai-completions'
    ? { ...model, compat: { ...model.compat, supportsReasoningEffort: false } }
    : model;
}

function restoreReasoningEffortCompat(model: Model<Api>): Model<Api> {
  if (model.api !== 'openai-completions') return model;
  const compat = model.compat as { supportsReasoningEffort?: boolean } | undefined;
  if (compat?.supportsReasoningEffort !== false) return model;
  return { ...model, compat: { ...compat, supportsReasoningEffort: undefined } };
}

export function applyMagpieThinking(
  model: Model<Api>,
  config: CustomProviderConfig,
  definition: CustomModelDef,
  catalog: MagpieThinkingCatalog | null,
): Model<Api> {
  if (!usesMagpieThinking(config) || definition.capabilityOverrides?.reasoning) return model;
  const snapshot = lookupMagpieSnapshot(catalog, config.baseUrl);
  const entry = snapshot?.models.find(candidate => candidate.id === model.id);
  if (entry?.reasoning === false) {
    return { ...model, reasoning: false, thinkingLevelMap: undefined };
  }
  if (entry?.reasoning === true) {
    if (hasDeclaredThinkingLevels(entry.levels)) {
      return restoreReasoningEffortCompat({ ...model, reasoning: true, thinkingLevelMap: entry.levels });
    }
    return disableReasoningEffortCompat({
      ...model,
      reasoning: true,
      thinkingLevelMap: NO_DECLARED_THINKING_LEVELS,
    });
  }
  // 本机默认 Magpie 在目录尚未拉取时，无明确档位的新推理模型保守沿用服务端默认值，避免发猜测档位。
  if (isMagpieDefaultUrl(config.baseUrl) && model.reasoning && !model.thinkingLevelMap) {
    return disableReasoningEffortCompat({ ...model, thinkingLevelMap: NO_DECLARED_THINKING_LEVELS });
  }
  return model;
}
