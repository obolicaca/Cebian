import { stream } from '@earendil-works/pi-ai/compat';
import { isCustomProvider } from '@/lib/providers/custom-models';
import { resolveModel } from '@/lib/providers/resolve-model';
import { isUsableModel } from '@/lib/providers/usable-models';
import {
  providerCredentials,
  customProviders,
  lastSelectedModel,
  type ModelIdentity,
} from '@/lib/persistence/storage';
import { resolveProviderApiKey } from '../providers/credentials';
export async function ask(
  override: ModelIdentity | undefined,
  systemPrompt: string,
  text: string,
  signal?: AbortSignal,
  emit?: (delta: string) => void,
) {
  const [creds, list, last] = await Promise.all([
    providerCredentials.getValue(),
    customProviders.getValue(),
    lastSelectedModel.getValue(),
  ]);
  const id = override ?? last;
  if (!id || !isUsableModel(id, creds, list ?? [])) throw Error('unsupported');
  const model = resolveModel(id, creds, list ?? []);
  if (!model) throw Error('unsupported');
  const apiKey = await resolveProviderApiKey(model.provider);
  // 兼容客户端要求非空占位值，只有明确选择本机无鉴权模型时才使用。
  const local = !apiKey && isCustomProvider(model.provider) && model.api === 'openai-completions' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(new URL(model.baseUrl).hostname);
  let result = '';
  for await (const e of stream(
    model,
    { systemPrompt, messages: [{ role: 'user', content: text, timestamp: Date.now() }] },
    { signal, apiKey: local ? 'unused' : apiKey },
  )) {
    if (e.type === 'text_delta') {
      result += e.delta;
      emit?.(e.delta);
    }
    if (e.type === 'done' && e.reason === 'length') throw Error('failed');
    if (e.type === 'error')
      throw Error(/401|403|429|quota|rate.limit/i.test(e.error.errorMessage ?? '') ? 'quota' : 'failed');
  }
  if (!result.trim()) throw Error('failed');
  return result.trim();
}
