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

// Keep the normal storage watch/read API. Enforce versioning at the shared write
// boundary, including credentials-only restores that bypass the settings form.
const mcpServers = {
  ...configured,
  setValue(next: MCPServerConfig[], issued?: { id: string; grant: string }) {
    return withCatalogLock(async () => {
      const previous = new Map((await configured.getValue()).map(s => [s.id, s]));
      const invalid = new Set(previous.keys());
      const configs = next.map(server => {
        const old = previous.get(server.id);
        // Only the issuance argument can install a grant. A stale settings write or
        // imported config cannot replay a catalogVersion from its input object.
        const grant = issued?.id === server.id ? issued.grant : undefined;
        // The provider has one session credential slot, even if several configs point to it.
        const displaced = issued && !grant && old?.catalogVersion?.startsWith('oauth:');
        const keep = !grant && !displaced && old && sameConnection(old, server);
        if (keep) invalid.delete(server.id);
        return { ...server, catalogVersion: grant ?? (keep ? configVersion(old) : crypto.randomUUID()) };
      });
      // Evict first: interruption can lose history, never attribute it to a new identity.
      if (invalid.size) await storage.removeItems(Array.from(invalid, catalogKey));
      await configured.setValue(configs);
      const retained = new Set(configs.map(s => s.id));
      await clearVerifications(Array.from(invalid).filter(id => !retained.has(id)));
    });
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

export { catalogKey, configVersion, invalidateCatalogGrant, localMcpSession, mcpServers, sameConnection, withCatalogLock,
  clearVerifications, saveVerification, verificationItem, verificationVersion, type VerificationResult };
