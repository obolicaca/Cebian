import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MCPSection } from './MCPSection';
import * as storageHook from '@/hooks/useStorageItem';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));

it('shows extension services and WebMCP alongside manual server management', () => {
  vi.stubGlobal('chrome', { runtime: { id: 'test' } });
  try {
    const html = renderToStaticMarkup(createElement(MCPSection));
    expect(html).toContain('WebMCP');
    expect(html).toContain('settings.mcp.browserSources.extensionsHint');
    expect(html).toContain('settings.mcp.actions.add');
  } finally { vi.unstubAllGlobals(); }
});

it('does not report an empty server list when reading local configuration failed', () => {
  vi.stubGlobal('chrome', { runtime: { id: 'test' } });
  const hook = vi.spyOn(storageHook, 'useStorageItem').mockImplementation((_item, fallback) => [fallback, vi.fn(), true, false]);
  try {
    const html = renderToStaticMarkup(createElement(MCPSection));
    expect(html).toContain('errors.mcpCatalogUnavailable');
    expect(html).not.toContain('settings.mcp.empty.title');
  } finally { hook.mockRestore(); vi.unstubAllGlobals(); }
});
