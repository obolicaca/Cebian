import { stream } from '@earendil-works/pi-ai/compat';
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
  let result = '';
  for await (const e of stream(
    model,
    { systemPrompt, messages: [{ role: 'user', content: text, timestamp: Date.now() }] },
    { signal, apiKey },
  )) {
    if (e.type === 'text_delta') {
      result += e.delta;
      emit?.(e.delta);
    }
    if (e.type === 'error')
      throw Error(/401|403|429|quota|rate.limit/i.test(e.error.errorMessage ?? '') ? 'quota' : 'failed');
  }
  if (!result.trim()) throw Error('failed');
  return result.trim();
}
