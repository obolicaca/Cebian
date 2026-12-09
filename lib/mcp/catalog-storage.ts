import { storage } from '#imports';
import type { MCPServerConfig } from '@/lib/persistence/storage';

const configured = storage.defineItem<MCPServerConfig[]>('local:mcpServers', { fallback: [] });
const catalogKey = (id: string) => `local:mcp.catalog:${id}` as const;
const configVersion = (s: MCPServerConfig) => s.catalogVersion ?? `legacy:${s.createdAt}:${s.updatedAt}`;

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

// Keep the normal storage watch/read API. Enforce versioning at the shared write
// boundary, including credentials-only restores that bypass the settings form.
const mcpServers = {
  ...configured,
  setValue(next: MCPServerConfig[]) {
    return withCatalogLock(async () => {
      const previous = new Map((await configured.getValue()).map(s => [s.id, s]));
      const invalid = new Set(previous.keys());
      const configs = next.map(server => {
        const old = previous.get(server.id);
        const keep = old && sameConnection(old, server);
        if (keep) invalid.delete(server.id);
        return { ...server, catalogVersion: keep ? configVersion(old) : crypto.randomUUID() };
      });
      // Evict first: interruption can lose history, never attribute it to a new identity.
      if (invalid.size) await storage.removeItems(Array.from(invalid, catalogKey));
      await configured.setValue(configs);
    });
  },
  removeValue(options?: Parameters<typeof configured.removeValue>[0]) {
    return withCatalogLock(async () => {
      const configs = await configured.getValue();
      if (configs.length) await storage.removeItems(configs.map(s => catalogKey(s.id)));
      await configured.removeValue(options);
    });
  },
};

export { catalogKey, configVersion, mcpServers, sameConnection, withCatalogLock };
