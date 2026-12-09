import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MCPSection } from './MCPSection';
import * as storageHook from '@/hooks/useStorageItem';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));

it('keeps the browser-source inspector closed while leaving manual server management available', () => {
  vi.stubGlobal('chrome', { runtime: { id: 'test' } });
  try {
    const html = renderToStaticMarkup(createElement(MCPSection));
    expect(html).toContain('settings.mcp.browserSources.title');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('settings.mcp.browserSources.extensionsHint');
    expect(html).toContain('settings.mcp.actions.add');
  } finally { vi.unstubAllGlobals(); }
});

it('does not report an empty server list when reading local configuration failed', () => {
  const hook = vi.spyOn(storageHook, 'useStorageItem').mockImplementation((_item, fallback) => [fallback, vi.fn(), true]);
  try {
    const html = renderToStaticMarkup(createElement(MCPSection));
    expect(html).toContain('errors.mcpCatalogUnavailable');
    expect(html).not.toContain('settings.mcp.empty.title');
  } finally { hook.mockRestore(); }
});
