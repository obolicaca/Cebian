import type { Api, Model } from '@earendil-works/pi-ai';
import type { CustomModelDef, CustomProviderConfig } from '@/lib/persistence/storage';
import { isMagpieDefaultUrl, magpieProtocol } from './magpie';
import { declaredThinkingLevels, type RemoteModelEntry } from './model-capabilities';
import type { ThinkingLevelMap } from './thinking-levels';

type CatalogThinking = { id: string; reasoning?: boolean; levels?: ThinkingLevelMap };

const NO_DECLARED_LEVELS = {
  off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null,
} satisfies ThinkingLevelMap;

export interface MagpieThinkingCatalog {
  fetchedAt: number;
  models: CatalogThinking[];
}

export const REFRESH_MAGPIE_THINKING = 'cebian:refresh-magpie-thinking';
export const MAGPIE_THINKING_RETRY_DELAY = 15_000;

export function usesLocalMagpieThinking(config: CustomProviderConfig): boolean {
  const api = magpieProtocol(config.protocol ?? config.magpieProtocol);
  return isMagpieDefaultUrl(config.baseUrl) && (api === 'openai-completions' || api === 'openai-responses');
}

export function readMagpieThinking(entries: RemoteModelEntry[]): CatalogThinking[] {
  return entries.map(entry => {
    if (entry.reasoning === false) return { id: entry.id, reasoning: false };
    const levels = declaredThinkingLevels(entry);
    return { id: entry.id, reasoning: levels ? true : entry.reasoning === true ? true : undefined, levels };
  });
}

export function applyMagpieThinking(
  model: Model<Api>,
  config: CustomProviderConfig,
  definition: CustomModelDef,
  catalog: MagpieThinkingCatalog | null,
): Model<Api> {
  if (!usesLocalMagpieThinking(config) || definition.capabilityOverrides?.reasoning) return model;
  const entry = catalog?.models.find(candidate => candidate.id === model.id);
  if (entry?.reasoning === false) return { ...model, reasoning: false, thinkingLevelMap: undefined };
  if (entry?.reasoning === true) return { ...model, reasoning: true, thinkingLevelMap: entry.levels ?? NO_DECLARED_LEVELS };
  // 目录没有声明档位时，已有配置继续有效。只有推理标记的新模型沿用服务端默认值。
  return model.reasoning && !model.thinkingLevelMap ? { ...model, thinkingLevelMap: NO_DECLARED_LEVELS } : model;
}
