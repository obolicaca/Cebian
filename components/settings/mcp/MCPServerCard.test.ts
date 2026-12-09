import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { MCPServerCard } from './MCPServerCard';
import type { MCPServerConfig } from '@/lib/persistence/storage';

vi.mock('@/lib/i18n', () => ({
  getDisplayLanguage: () => 'en',
  t: (key: string, args?: string[] | number) => [key, args].filter(x => x !== undefined).join(' '),
}));

const server: MCPServerConfig = {
  id: 'notes', name: 'Notes', enabled: true, schemaVersion: 1, createdAt: 0, updatedAt: 0,
  auth: { type: 'none' }, transport: { type: 'sse', url: 'https://notes.invalid/mcp' },
};

it('renders a supplied display title as text alongside the stable tool name', () => {
  const snapshot = { fetchedAt: 100, stale: false, tools: [{ name: 'lookup', displayName: 'Find records', modelVisible: true, description: '' }] };
  const html = renderToStaticMarkup(createElement(MCPServerCard, { server, snapshot, searching: true }));
  expect(html).toContain('Find records');
  expect(html).toContain('lookup');
});

it('distinguishes a source with no successful discovery from a verified empty list', () => {
  const unknown = renderToStaticMarkup(createElement(MCPServerCard, { server }));
  expect(unknown).toContain('settings.mcp.catalog.unknown');
  expect(unknown).not.toContain('settings.mcp.catalog.discovered');
  expect(unknown).not.toContain('<time');

  const empty = renderToStaticMarkup(createElement(MCPServerCard, {
    server, searching: true, snapshot: { fetchedAt: 1_700_000_000_000, stale: false, tools: [] },
  }));
  expect(empty).toContain('settings.mcp.catalog.discovered 0');
  expect(empty).toContain('settings.mcp.catalog.modelVisibleCount 0');
  expect(empty).toContain('2023-11-14T22:13:20.000Z');
  expect(empty).not.toContain('settings.mcp.catalog.unknown');
});

it('shows historical and disabled states without calling the source online, and keeps App-only text inert', () => {
  const tools = [
    { name: 'search', description: 'Find notes', modelVisible: true },
    { name: 'layout', description: '<img src=x onerror=alert(1)>', modelVisible: false },
  ];
  const markup = renderToStaticMarkup(createElement(MCPServerCard, {
    server: { ...server, enabled: false }, snapshot: { fetchedAt: 100, stale: true, tools },
    matches: [tools[1]], searching: true,
  }));
  expect(markup).toContain('settings.mcp.catalog.historical');
  expect(markup).toContain('settings.mcp.status.disabled');
  expect(markup).toContain('settings.mcp.catalog.discovered 2');
  expect(markup).toContain('settings.mcp.catalog.modelVisibleCount 1');
  expect(markup).toContain('aria-expanded="true"');
  expect(markup).toContain('settings.mcp.catalog.appOnly');
  expect(markup).toContain('&lt;img');
  expect(markup).not.toContain('<img');
  expect(markup).not.toContain('Find notes');
  expect(markup).not.toContain('settings.mcp.status.connected');
});

it('keeps only the header verification action when the tool list is expanded', () => {
  const markup = renderToStaticMarkup(createElement(MCPServerCard, { server, searching: true }));
  expect(markup.match(/aria-label="settings\.mcp\.actions\.verifyConnection"/g)).toHaveLength(1);
  expect(markup).not.toContain('settings.mcp.actions.inspectStatus');
  expect(markup).not.toContain('settings.mcp.status.connected');
  expect(markup).not.toContain('settings.mcp.status.lastError');
  const unavailable = renderToStaticMarkup(createElement(MCPServerCard, { server, searching: true, readNotice: 'Cannot read catalog' }));
  expect(unavailable).not.toContain('settings.mcp.actions.inspectStatus');
});

it('identifies the source without displaying credentials or endpoint parameters in the catalog', () => {
  const html = renderToStaticMarkup(createElement(MCPServerCard, { searching: true, server: {
    ...server, transport: { ...server.transport, url: 'https://user:secret@notes.invalid/private?token=sensitive' },
  } }));
  expect(html).toContain('https://notes.invalid');
  expect(html).not.toMatch(/secret|private\?token|sensitive/);
});
