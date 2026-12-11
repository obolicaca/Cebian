import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MCPServerCatalog } from './MCPServerCatalog';
import type { MCPServerConfig } from '@/lib/persistence/storage';

vi.mock('@/lib/browser/file-picker', () => ({ filePicker: {} }));

vi.mock('@/lib/i18n', () => ({ getDisplayLanguage: () => 'en', t: (key: string) => key }));

it('makes the catalog keyboard-searchable and sortable without selecting an active model', () => {
  const server: MCPServerConfig = {
    id: 'books', name: 'Books', enabled: true, schemaVersion: 1, createdAt: 0, updatedAt: 0,
    auth: { type: 'none' }, transport: { type: 'sse', url: 'https://books.invalid' },
  };
  const html = renderToStaticMarkup(createElement(MCPServerCatalog, { servers: [server], catalog: {} }));
  expect(html).toContain('type="search"');
  expect(html).toContain('settings.mcp.catalog.search');
  expect(html).toContain('role="radiogroup"');
  expect(html.match(/role="radio"/g)).toHaveLength(2);
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('Books');
  const unavailable = renderToStaticMarkup(createElement(MCPServerCatalog, { servers: [server], catalog: { books: null } }));
  expect(unavailable).toContain('errors.mcpCatalogUnavailable');
  expect(unavailable).not.toContain('settings.mcp.catalog.unknown');
  const legacy = renderToStaticMarkup(createElement(MCPServerCatalog, { servers: [server], catalog: { books: 'legacy_protected' } }));
  expect(legacy).toContain('settings.mcp.catalog.legacyProtected');
  expect(legacy).not.toContain('settings.mcp.catalog.unknown');
  expect(legacy).not.toContain('<time');
});
