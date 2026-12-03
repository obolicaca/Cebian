import { isExtensionPageSender } from '@/lib/ipc/sender';
import { magpieThinkingCatalog } from '@/lib/persistence/session-storage';
import { customProviders } from '@/lib/persistence/storage';
import { fetchRemoteModels, findCustomProvider } from '@/lib/providers/custom-models';
import { magpieBaseUrl } from '@/lib/providers/magpie';
import {
  REFRESH_MAGPIE_THINKING, MAGPIE_THINKING_RETRY_DELAY, usesLocalMagpieThinking, readMagpieThinking,
} from '@/lib/providers/magpie-thinking';

const CACHE_TTL = 5 * 60_000;
let inFlight: Promise<boolean> | undefined;
let failedAt = 0;

export function refreshMagpieThinking(modelId: string): Promise<boolean> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const cached = await magpieThinkingCatalog.getValue();
    const now = Date.now();
    const ttl = cached?.models.some(model => model.id === modelId) ? CACHE_TTL : MAGPIE_THINKING_RETRY_DELAY;
    if (cached && now - cached.fetchedAt < ttl) return true;
    if (now - failedAt < MAGPIE_THINKING_RETRY_DELAY) return false;
    try {
      // 本机 Magpie 的目录可匿名读取。自动刷新只访问固定回环地址。
      const entries = await fetchRemoteModels(magpieBaseUrl('openai-completions'), '', undefined, {
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      });
      if (entries.length === 0) {
        failedAt = Date.now();
        return false;
      }
      await magpieThinkingCatalog.setValue({ fetchedAt: Date.now(), models: readMagpieThinking(entries) });
      failedAt = 0;
      return true;
    } catch {
      failedAt = Date.now();
      return false;
    }
  })().finally(() => { inFlight = undefined; });
  return inFlight;
}

export function registerMagpieThinkingHandler(): void {
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg?.type !== REFRESH_MAGPIE_THINKING || !isExtensionPageSender(sender) ||
        typeof msg.provider !== 'string' || typeof msg.modelId !== 'string') return false;
    void (async () => {
      const providers = await customProviders.getValue();
      const config = findCustomProvider(providers, msg.provider);
      if (!config?.models.some(model => model.modelId === msg.modelId) || !usesLocalMagpieThinking(config)) return false;
      return refreshMagpieThinking(msg.modelId);
    })().then(result => respond(result), () => respond(false));
    return true;
  });
}
