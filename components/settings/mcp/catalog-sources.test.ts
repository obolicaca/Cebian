import { expect, it } from 'vitest';
import type { MCPServerConfig } from '@/lib/persistence/storage';
import { catalogSources } from './catalog-sources';

const source = (id: string): MCPServerConfig => ({
  id, name: id, auth: { type: 'none' }, transport: { type: 'sse', url: 'https://example.invalid' },
  enabled: true, schemaVersion: 1, createdAt: 0, updatedAt: 0,
});

const tool = (name: string, description = '') => ({ name, description, modelVisible: true });
const servers = ['Zoo', 'Unknown', 'Books'].map(source);
const catalog = {
  Zoo: { fetchedAt: 20, stale: false, tools: [tool('search'), tool('list')] },
  Books: { fetchedAt: 10, stale: true, tools: [tool('search'), tool('find', 'Search titles')] },
  Removed: { fetchedAt: 30, stale: false, tools: [tool('search')] },
};

it('searches names and descriptions offline, retaining both configured owners of a same-named tool', () => {
  const results = catalogSources(servers, catalog, ' SeArCh ', 'name', 'en');
  expect(results.map(row => [row.server.id, row.matches.map(tool => tool.name)])).toEqual([
    ['Books', ['find', 'search']], ['Zoo', ['search']],
  ]);
});

it('orders unfiltered sources by last verification, newest first and unknown last', () => {
  expect(catalogSources(servers, catalog, ' ', 'verified', 'en').map(row => row.server.id)).toEqual(['Zoo', 'Books', 'Unknown']);
});

it('finds a tool by either its display title or stable raw name', () => {
  const source = { Books: { fetchedAt: 10, stale: false, tools: [{ ...tool('lookup'), displayName: 'Find records' }] } };
  for (const needle of ['FIND', 'LOOKUP']) expect(catalogSources(servers, source, needle, 'name')[0]?.matches[0].name).toBe('lookup');
});
