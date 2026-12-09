import type { MCPCatalog } from '@/lib/mcp/catalog';
import type { MCPServerConfig } from '@/lib/persistence/storage';

type CatalogOrder = 'name' | 'verified';

function catalogSources(servers: MCPServerConfig[], catalog: MCPCatalog, query: string, order: CatalogOrder, locale?: string) {
  const needle = query.trim().toLocaleLowerCase(locale);
  const { compare } = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  return servers.flatMap(server => {
    const entry = Object.hasOwn(catalog, server.id) ? catalog[server.id] : undefined;
    const legacyProtected = entry === 'legacy_protected';
    const snapshot = legacyProtected ? undefined : entry;
    const matches = (snapshot?.tools ?? []).filter(tool => !needle ||
      tool.name.toLocaleLowerCase(locale).includes(needle) || tool.displayName?.toLocaleLowerCase(locale).includes(needle) || tool.description.toLocaleLowerCase(locale).includes(needle));
    if (needle && !matches.length && snapshot !== null && !legacyProtected) return [];
    matches.sort((a, b) => compare(a.displayName ?? a.name, b.displayName ?? b.name) || compare(a.name, b.name));
    return [{ server, snapshot, matches, legacyProtected }];
  }).sort((a, b) => {
    if (order === 'verified') {
      const byTime = (b.snapshot?.fetchedAt ?? -1) - (a.snapshot?.fetchedAt ?? -1);
      if (byTime) return byTime;
    }
    return compare(a.server.name, b.server.name);
  });
}

export { catalogSources, type CatalogOrder };
