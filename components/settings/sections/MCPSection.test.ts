import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MCPSection } from './MCPSection';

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
