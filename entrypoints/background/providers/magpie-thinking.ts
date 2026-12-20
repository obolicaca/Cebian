import { isExtensionPageSender } from '@/lib/ipc/sender';
import { magpieThinkingCatalog } from '@/lib/persistence/session-storage';
import { customProviders, providerCredentials } from '@/lib/persistence/storage';
import { fetchRemoteModels, findCustomProvider } from '@/lib/providers/custom-models';
import { magpieBaseUrl, magpieCatalogBaseUrl } from '@/lib/providers/magpie';
import {
  REFRESH_MAGPIE_THINKING,
  MAGPIE_THINKING_RETRY_DELAY,
  usesMagpieThinking,
  readMagpieThinking,
  lookupMagpieSnapshot,
  upsertMagpieSnapshot,
} from '@/lib/providers/magpie-thinking';

const CACHE_TTL = 5 * 60_000;
const inFlightByUrl = new Map<string, Promise<boolean>>();
const failedAtByUrl = new Map<string, number>();
/** 串行化不同 Magpie 端点的目录写回，避免并发 read-modify-write 丢失另一个 URL 的快照。 */
let catalogWriteChain: Promise<void> = Promise.resolve();

export interface MagpieRefreshTarget {
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
}

const DEFAULT_TARGET: MagpieRefreshTarget = {
  baseUrl: magpieBaseUrl('openai-completions'),
};

export function refreshMagpieThinking(
  modelId: string,
  target: MagpieRefreshTarget = DEFAULT_TARGET,
): Promise<boolean> {
  const catalogUrl = magpieCatalogBaseUrl(target.baseUrl);
  const existing = inFlightByUrl.get(catalogUrl);
  if (existing) return existing;

  const task = (async () => {
    const cached = await magpieThinkingCatalog.getValue();
    const snapshot = lookupMagpieSnapshot(cached, target.baseUrl);
    const now = Date.now();
    const ttl = snapshot?.models.some(model => model.id === modelId) ? CACHE_TTL : MAGPIE_THINKING_RETRY_DELAY;
    if (snapshot && now - snapshot.fetchedAt < ttl) return true;
    if (now - (failedAtByUrl.get(catalogUrl) ?? 0) < MAGPIE_THINKING_RETRY_DELAY) return false;
    try {
      // 按该 Magpie 提供商配置的目录地址与凭据拉取 /v1/models；本机默认回环也支持匿名读取。
      const entries = await fetchRemoteModels(catalogUrl, target.apiKey ?? '', target.headers, {
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      });
      if (entries.length === 0) {
        failedAtByUrl.set(catalogUrl, Date.now());
        return false;
      }
      const snapshot = { fetchedAt: Date.now(), models: readMagpieThinking(entries) };
      catalogWriteChain = catalogWriteChain.catch(() => undefined).then(async () => {
        const latest = await magpieThinkingCatalog.getValue();
        await magpieThinkingCatalog.setValue(upsertMagpieSnapshot(latest, target.baseUrl, snapshot));
      });
      await catalogWriteChain;
      failedAtByUrl.delete(catalogUrl);
      return true;
    } catch {
      failedAtByUrl.set(catalogUrl, Date.now());
      return false;
    }
  })().finally(() => {
    inFlightByUrl.delete(catalogUrl);
  });

  inFlightByUrl.set(catalogUrl, task);
  return task;
}

export function registerMagpieThinkingHandler(): void {
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg?.type !== REFRESH_MAGPIE_THINKING || !isExtensionPageSender(sender) ||
        typeof msg.provider !== 'string' || typeof msg.modelId !== 'string') return false;
    void (async () => {
      const [providers, creds] = await Promise.all([
        customProviders.getValue(),
        providerCredentials.getValue(),
      ]);
      const config = findCustomProvider(providers, msg.provider);
      if (!config?.models.some(model => model.modelId === msg.modelId) || !usesMagpieThinking(config)) return false;
      const cred = creds[msg.provider];
      const apiKey = cred?.authType === 'apiKey' ? cred.apiKey : '';
      return refreshMagpieThinking(msg.modelId, {
        baseUrl: config.baseUrl,
        apiKey,
        headers: config.headers,
      });
    })().then(result => respond(result), () => respond(false));
    return true;
  });
}
