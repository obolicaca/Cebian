import { storage } from '#imports';
import type { MCPServerConfig } from '@/lib/persistence/storage';
import { qwennoteSessionKey, readQwennoteCredential, sameQwennoteCredential, usesQwennoteSession } from './qwennote-constants';

const configured = storage.defineItem<MCPServerConfig[]>('local:mcpServers', { fallback: [] });
const catalogKey = (id: string) => `local:mcp.catalog:${id}` as const;
const configVersion = (s: MCPServerConfig) => s.catalogVersion ?? `legacy:${s.createdAt}:${s.updatedAt}`;
const verificationKey = (id: string) => `session:mcp.verification:${id}` as const;
const verificationVersion = (s: MCPServerConfig) => `${configVersion(s)}:${s.updatedAt}:${s.enabled}`;

type VerificationResult = 'ok' | 'auth' | 'permission' | 'endpoint' | 'retry' | 'service' | 'connection';
interface VerificationRecord { version: string; result: VerificationResult }

const verificationItem = (id: string) => storage.defineItem<VerificationRecord | null>(verificationKey(id), { fallback: null });

async function saveVerification(id: string, version: string, result: VerificationResult, credential: Awaited<ReturnType<typeof readQwennoteCredential>>) {
  return withCatalogLock(async () => {
    const current = (await configured.getValue()).find(s => s.id === id);
    if (!current?.enabled || verificationVersion(current) !== version) return false;
    if (usesQwennoteSession(current) && !sameQwennoteCredential(credential, await readQwennoteCredential())) return false;
    await verificationItem(id).setValue({ version, result });
    return true;
  });
}

async function clearVerifications(ids: string[]) {
  if (ids.length) await storage.removeItems(ids.map(verificationKey)).catch(() => {
    console.warn('[mcp] Could not clear server verification results');
  });
}

// Settings pages, the backup importer and the worker are separate writers.
// Never allow a finishing discovery to put back a snapshot a config edit just removed.
let pending = Promise.resolve();
async function withCatalogLock<T>(work: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks) return navigator.locks.request('cebian:mcp-catalog', work);
  const next = pending.then(work);
  pending = next.then(() => {}, () => {});
  return next;
}

function sameConnection(a: MCPServerConfig, b: MCPServerConfig): boolean {
  const ah = a.transport.headers ?? {}, bh = b.transport.headers ?? {};
  return a.transport.type === b.transport.type && a.transport.url === b.transport.url &&
    Object.keys(ah).length === Object.keys(bh).length && Object.keys(ah).every(k => ah[k] === bh[k]) &&
    a.auth.type === b.auth.type && !(a.auth.type === 'bearer' && b.auth.type === 'bearer' && a.auth.token !== b.auth.token);
}

// A live removal/replacement is a disconnect, unlike starting a browser with
// empty session storage. Compare generations so a delayed event cannot revoke a new login.
async function invalidateCatalogGrant(id: string, previousGrant: string) {
  await withCatalogLock(async () => {
    const configs = await configured.getValue();
    if (!configs.some(s => s.id === id && s.catalogVersion === previousGrant)) return;
    await configured.setValue(configs.map(s => s.id === id ? { ...s, catalogVersion: `oauth:${crypto.randomUUID()}` } : s));
    await storage.removeItem(catalogKey(id));
  });
}

type IssuedGrant = { id: string; grant: string };

function mutateMcpServers<T>(work: (
  current: MCPServerConfig[],
  write: (next: MCPServerConfig[], issued?: IssuedGrant) => Promise<MCPServerConfig[]>,
) => Promise<T>): Promise<T> {
  return withCatalogLock(async () => {
    const current = await configured.getValue();
    return work(current, async (next, issued) => {
      const previous = new Map(current.map(s => [s.id, s]));
      const invalid = new Set(previous.keys());
      const configs = next.map(proposed => {
        // 备份恢复等完整列表写入也不能让待补齐记录发出请求。
        const server: MCPServerConfig = proposed.pendingSetup ? {
          ...proposed, enabled: false, auth: { type: 'bearer', token: '' },
          pendingSetup: { enableOnCompletion: proposed.pendingSetup.enableOnCompletion === true },
        } : proposed;
        const old = previous.get(server.id);
        // 只有 OAuth 签发路径可以安装授权版本。备份或设置不能重放旧版本。
        const grant = issued?.id === server.id ? issued.grant : undefined;
        const displaced = issued && !grant && old?.catalogVersion?.startsWith('oauth:');
        const keep = !grant && !displaced && old && sameConnection(old, server);
        if (keep) invalid.delete(server.id);
        return { ...server, catalogVersion: grant ?? (keep ? configVersion(old) : crypto.randomUUID()) };
      });
      // 先移除旧目录，避免中断时将目录归给不同的连接。
      if (invalid.size) await storage.removeItems(Array.from(invalid, catalogKey));
      await configured.setValue(configs);
      const retained = new Set(configs.map(s => s.id));
      await clearVerifications(Array.from(invalid).filter(id => !retained.has(id)));
      return configs;
    });
  });
}

// 备份等完整列表写入也沿用同一版本和目录机制。
const mcpServers = {
  ...configured,
  setValue(next: MCPServerConfig[], issued?: IssuedGrant) {
    return mutateMcpServers(async (_current, write) => { await write(next, issued); });
  },
  removeValue(options?: Parameters<typeof configured.removeValue>[0]) {
    return withCatalogLock(async () => {
      const configs = await configured.getValue();
      if (configs.length) await storage.removeItems(configs.map(s => catalogKey(s.id)));
      await configured.removeValue(options);
      await clearVerifications(configs.map(s => s.id));
    });
  },
};

// Keep credential values in the worker. Compare the reviewed config generation
// again after confirmation, so an old settings card cannot sign out a new grant.
async function localMcpSession(id: string, version: string, signOut: boolean): Promise<boolean> {
  return withCatalogLock(async () => {
    const configs = await configured.getValue();
    const server = configs.find(s => s.id === id);
    if (!server || configVersion(server) !== version || !usesQwennoteSession(server)) return false;
    const credential = await readQwennoteCredential();
    if (!credential || credential.serverId !== id || (server.catalogVersion?.startsWith('oauth:') && credential.catalogGrant !== version)) return false;
    if (signOut) {
      await storage.removeItem(catalogKey(id));
      await chrome.storage.session.remove(qwennoteSessionKey);
      await configured.setValue(configs.map(s => s.id === id ? { ...s, enabled: false, updatedAt: Date.now(), catalogVersion: crypto.randomUUID() } : s));
    }
    return true;
  });
}

export { catalogKey, configVersion, invalidateCatalogGrant, localMcpSession, mcpServers, mutateMcpServers, sameConnection, withCatalogLock,
  clearVerifications, saveVerification, verificationItem, verificationVersion, type VerificationResult };
