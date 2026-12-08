import type { CustomModelDef } from '@/lib/persistence/storage';
import type { RemoteModelEntry } from './model-capabilities';

function tokenLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function readMagpieModelDetails(entry: RemoteModelEntry): Pick<CustomModelDef, 'name' | 'contextWindow' | 'maxTokens' | 'toolCalling'> {
  const name = typeof entry.display_name === 'string' ? entry.display_name.trim() : '';
  const contextWindow = tokenLimit(entry.context_window) ?? tokenLimit(entry.context_length) ?? tokenLimit(entry.max_input_tokens);
  const maxTokens = tokenLimit(entry.max_output_tokens);
  return {
    name: name || entry.id,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(typeof entry.tool_call === 'boolean' ? { toolCalling: entry.tool_call } : {}),
  };
}

export const MAGPIE_ORIGIN = 'http://127.0.0.1:3425';
export const MAGPIE_EXAMPLE_KEY = 'magpie';
export const MAGPIE_RECOMMENDED_MODEL = 'group/cheap-first';

export const MAGPIE_PROTOCOLS = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
  'google-generative-ai': 'Gemini generateContent',
} as const;

export type MagpieProtocol = keyof typeof MAGPIE_PROTOCOLS;
export const DEFAULT_MAGPIE_PROTOCOL = 'openai-completions';

export function magpieProtocol(value?: string): MagpieProtocol {
  return value && Object.hasOwn(MAGPIE_PROTOCOLS, value) ? value as MagpieProtocol : DEFAULT_MAGPIE_PROTOCOL;
}

export function magpieBaseUrl(protocol: MagpieProtocol): string {
  return protocol === 'openai-completions' || protocol === 'openai-responses' ? MAGPIE_ORIGIN + '/v1' : MAGPIE_ORIGIN;
}

export function isMagpieDefaultUrl(value: string): boolean {
  const url = value.trim().replace(/\/+$/, '');
  return url === MAGPIE_ORIGIN || url === MAGPIE_ORIGIN + '/v1';
}

export function isMagpieProvider(config: { name: string; baseUrl: string; magpieProtocol?: MagpieProtocol; protocol?: MagpieProtocol }): boolean {
  return config.magpieProtocol !== undefined ||
    config.protocol === undefined && config.name.trim().toLowerCase() === 'magpie' && isMagpieDefaultUrl(config.baseUrl);
}

export function magpieCatalogBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '').replace(/\/v1(?:beta)?$/, '') + '/v1';
}
