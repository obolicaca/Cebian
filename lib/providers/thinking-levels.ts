import { getSupportedThinkingLevels, type Api, type Model } from '@earendil-works/pi-ai';
import type { ThinkingLevel as PiThinkingLevel } from '@earendil-works/pi-agent-core';

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];
export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;

function ultraEffort(model: Model<Api>): string | undefined {
  const map: ThinkingLevelMap | undefined = model.thinkingLevelMap;
  return model.reasoning && (model.api === 'openai-completions' || model.api === 'openai-responses')
    ? map?.ultra ?? undefined : undefined;
}

export function getChatThinkingLevels(model: Model<Api>): ThinkingLevel[] {
  const levels = getSupportedThinkingLevels(model);
  return ultraEffort(model) ? [...levels, 'ultra'] : levels;
}

export function clampChatThinkingLevel(model: Model<Api>, requested: string): ThinkingLevel {
  const supportsUltra = Boolean(ultraEffort(model));
  const levels = getSupportedThinkingLevels(model);
  if (supportsUltra && (requested === 'ultra' || levels.length === 0)) return 'ultra';
  const requestedIndex = THINKING_LEVELS.findIndex(level => level === requested);
  return levels.find(level => THINKING_LEVELS.indexOf(level) >= requestedIndex) ?? levels.at(-1) ?? 'off';
}

export function sdkThinkingLevel(level: ThinkingLevel): PiThinkingLevel {
  return level === 'ultra' ? 'max' : level;
}

/** 仅在本次请求的模型副本中，用 SDK 的 max 档发送 Ultra 的实际值。 */
export function ultraRequestModel(model: Model<Api>): Model<Api> {
  const effort = ultraEffort(model);
  return effort ? { ...model, thinkingLevelMap: { ...model.thinkingLevelMap, max: effort } } : model;
}
