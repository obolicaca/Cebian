import type { CustomModelDef, CustomProviderConfig, ProviderCredential } from '@/lib/persistence/storage';
import { t } from '@/lib/i18n';
import { readModelCapabilities } from './model-capabilities';

const BAILIAN_ID = 'builtin-bailian';
const BAILIAN_PROVIDER = `custom:${BAILIAN_ID}`;
const BAILIAN_LABEL = 'BaiLian(CN)';
const BAILIAN_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const CATALOG_URL = new URL('/api/v1/models', BAILIAN_BASE_URL);
const PAGE_SIZE = 100;
const CHAT_CAPABILITIES = ['TG', 'Reasoning', 'VU', 'Multimodal-Omni'];

interface CatalogModel {
  model: string;
  name?: string;
  capabilities?: string[];
  features?: string[];
  inference_metadata?: { request_modality?: string[]; response_modality?: string[] };
  model_info?: { context_window?: number; max_output_tokens?: number };
}

interface CatalogPage {
  success?: boolean;
  output?: { models?: CatalogModel[]; total?: number };
}

function bailianConfig(models: CustomModelDef[]): CustomProviderConfig {
  return { id: BAILIAN_ID, name: BAILIAN_LABEL, baseUrl: BAILIAN_BASE_URL, models };
}

function connectedBailianConfig(credential: ProviderCredential | undefined): CustomProviderConfig | undefined {
  if (credential?.authType !== 'apiKey' || !credential.apiKey || !Array.isArray(credential.discoveredModels)) return;
  return bailianConfig(credential.discoveredModels);
}

async function readModels<T>(url: string | URL, apiKey: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
    redirect: 'error',
    signal,
  });
  if (!response.ok) throw new Error(t('errors.network.requestFailed', [response.status]));
  return await response.json() as T;
}

async function fetchCatalog(apiKey: string, signal: AbortSignal): Promise<Map<string, CatalogModel>> {
  const models = new Map<string, CatalogModel>();
  for (let page = 1; page <= 20; page++) {
    const url = new URL(CATALOG_URL);
    url.searchParams.set('page_no', String(page));
    url.searchParams.set('page_size', String(PAGE_SIZE));
    const result = await readModels<CatalogPage>(url, apiKey, signal);
    const entries = result.success && result.output?.models;
    if (!Array.isArray(entries)) throw new Error(t('provider.apiKey.noModels'));
    if (!entries.length) break;
    for (const entry of entries) {
      if (typeof entry?.model === 'string') models.set(entry.model.toLowerCase(), entry);
    }
    if (entries.length < PAGE_SIZE || (result?.output?.total ?? Infinity) <= page * PAGE_SIZE) break;
  }
  return models;
}

function isChatModel(id: string, meta?: CatalogModel): boolean {
  // The compatibility listing contains model IDs that require a separate API.
  if (/(?:^|[-/])(?:embedding|rerank|realtime|tts|asr|speech|transcribe)(?:[-./]|$)/i.test(id) ||
      /^(?:qwen-(?:image|audio|mt-image)|wan\d|z-image|happyhorse|happyoyster|gui-plus|qwen-deep-(?:research|search-planning))(?:[-.]|$)/i.test(id)) return false;
  const output = meta?.inference_metadata?.response_modality;
  if (Array.isArray(output) && output.length && !output.includes('Text')) return false;
  const capabilities = meta?.capabilities;
  return !Array.isArray(capabilities) || !capabilities.length ||
    capabilities.some((capability) => CHAT_CAPABILITIES.includes(capability));
}

function modelDefinition(id: string, meta?: CatalogModel): CustomModelDef {
  const info = meta?.model_info;
  const input = meta?.inference_metadata?.request_modality;
  const capabilities = readModelCapabilities({ ...meta, id }, BAILIAN_BASE_URL);
  return {
    modelId: id,
    name: typeof meta?.name === 'string' && meta.name.trim() ? meta.name : id,
    reasoning: capabilities.reasoning ?? false,
    image: capabilities.image ?? (!input?.length && /^(?:(?:qwen[\d.]*-(?:vl|omni))|qwen4-max|qwen3\.[5-8]-(?:max|plus|flash)|(?:kimi\/)?kimi-k(?:2\.5|3)|qwen3\.5-ocr)(?:[-.]|$)/i.test(id)),
    ...(capabilities.thinkingLevelMap ? { thinkingLevelMap: capabilities.thinkingLevelMap } : {}),
    toolCalling: Array.isArray(meta?.features) && meta.features.includes('function-calling'),
    ...(typeof info?.context_window === 'number' && info.context_window > 0 ? { contextWindow: info.context_window } : {}),
    ...(typeof info?.max_output_tokens === 'number' && info.max_output_tokens > 0 ? { maxTokens: info.max_output_tokens } : {}),
  };
}

async function fetchBailianModels(apiKey: string): Promise<CustomModelDef[]> {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
  try {
    const ids = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page < 20; page++) {
      const url = new URL(`${BAILIAN_BASE_URL}/models`);
      if (after) url.searchParams.set('after', after);
      const response = await readModels<{ data?: { id?: string }[]; has_more?: boolean; last_id?: string }>(url, apiKey, signal);
      if (!Array.isArray(response.data)) throw new Error(t('provider.apiKey.noModels'));
      for (const model of response.data) {
        if (typeof model?.id === 'string' && model.id.trim()) ids.add(model.id);
      }
      if (!response.has_more || !response.last_id || response.last_id === after) break;
      after = response.last_id;
    }
    const metadata = await fetchCatalog(apiKey, signal);
    const models = [...ids].flatMap((id) => {
      const meta = metadata.get(id.toLowerCase());
      return isChatModel(id, meta) ? [modelDefinition(id, meta)] : [];
    });
    if (!models.length) throw new Error(t('provider.apiKey.noModels'));
    return models;
  } finally {
    controller.abort();
  }
}

export { BAILIAN_ID, BAILIAN_PROVIDER, BAILIAN_LABEL, BAILIAN_BASE_URL, bailianConfig, connectedBailianConfig, fetchBailianModels };
