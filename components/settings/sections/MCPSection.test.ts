import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPSection } from './MCPSection';
import { setupMcpConfiguration } from '@/entrypoints/background/mcp/setup';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { mcpServers, type MCPServerConfig } from '@/lib/persistence/storage';
import { qwennoteEndpoint } from '@/lib/mcp/qwennote-constants';
import * as storageHook from '@/hooks/useStorageItem';

vi.mock('@/lib/browser/file-picker', () => ({ filePicker: {} }));

vi.mock('@/lib/i18n', () => ({ getDisplayLanguage: () => 'en', t: (key: string, args?: string[]) => Array.isArray(args) ? [key, ...args].join(' ') : key }));

it('shows extension services and WebMCP alongside manual server management', () => {
  vi.stubGlobal('chrome', { runtime: { id: 'test' } });
  try {
    const html = renderToStaticMarkup(createElement(MCPSection));
    expect(html).toContain('WebMCP');
    expect(html).toContain('settings.mcp.browserSources.extensionsHint');
    expect(html).toContain('settings.mcp.actions.add');
  } finally { vi.unstubAllGlobals(); }
});

it('shows saved QwenNote connections in the standard server list without a dedicated authorization section', () => {
  vi.stubGlobal('chrome', { runtime: { id: 'test' } });
  const server: MCPServerConfig = {
    id: 'notes', name: 'qwennote', enabled: true, schemaVersion: 1, createdAt: 1, updatedAt: 1,
    transport: { type: 'streamable-http', url: qwennoteEndpoint }, auth: { type: 'none' },
  };
  const hook = vi.spyOn(storageHook, 'useStorageItem').mockReturnValue([[server], vi.fn(), false, false]);
  try {
    const html = renderToStaticMarkup(createElement(MCPSection));
    expect(html).toContain('qwennote<');
    expect(html).toContain('settings.mcp.actions.refreshTools');
    expect(html).not.toMatch(/settings\.mcp\.(?:verify\.authorization|qwennote\.(?:connectReadOnly|reopen|connected))/);
  } finally { hook.mockRestore(); vi.unstubAllGlobals(); }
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

describe('server setup in settings', () => {
  const require = createRequire(import.meta.url);
  const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');
  const sendMessage = vi.fn();
  let root: Root;

  beforeEach(async () => {
    const { window } = parseHTML('<html><body><main></main></body></html>');
    for (const key of ['window', 'document', 'HTMLElement', 'Event', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLFormElement', 'MutationObserver']) vi.stubGlobal(key, window[key]);
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    vi.stubGlobal('getComputedStyle', () => ({ animationName: 'none' }));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    fakeBrowser.reset();
    vi.stubGlobal('chrome', { ...fakeBrowser, runtime: { ...fakeBrowser.runtime, sendMessage } });
    sendMessage.mockResolvedValue(undefined);
    root = createRoot(document.querySelector('main')!);
    await act(async () => root.render(createElement(MCPSection)));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sendMessage.mockReset();
  });

  const button = (label: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === label)!;
  const click = (element: HTMLElement) => act(async () => element.click());

  it('previews pasted JSON and saves the chosen entries without asking to verify', async () => {
    const text = '{"mcpServers":{"Notes":{"url":"https://notes.invalid/mcp","headers":{"X-Token":"private-token"}},"Tasks":{"url":"https://tasks.invalid/mcp"}}}';
    sendMessage.mockImplementation(async message => {
      if (message.type === 'mcp_setup_preview') return { ok: true, value: {
        draftId: 'pasted-draft', expiresAt: Number.MAX_SAFE_INTEGER,
        rows: [
          { key: 'a', name: 'Notes', url: 'https://notes.invalid/mcp', transport: 'streamable-http', auth: 'none', headerNames: ['X-Token'], credentialsReady: true, state: 'ready', issues: [] },
          { key: 'b', name: 'Tasks', url: 'https://tasks.invalid/mcp', transport: 'streamable-http', auth: 'none', headerNames: [], credentialsReady: true, state: 'ready', issues: [] },
        ],
      } };
      if (message.type === 'mcp_setup_save') return { ok: true, value: { rows: [{ key: 'a', status: 'added' }] } };
    });

    await click(button('settings.mcp.setup.importJson'));
    const input = document.querySelector('textarea')!;
    await act(async () => {
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(button('settings.mcp.setup.preview'));
    expect(sendMessage).toHaveBeenCalledWith({ type: 'mcp_setup_preview', source: { text } });
    expect(document.body.textContent).toContain('X-Token');
    expect(document.body.textContent).not.toContain('private-token');
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'mcp_setup_save' }));

    await click(document.querySelector<HTMLElement>('[role="checkbox"][aria-label="Tasks"]')!);
    await click(button('common.save'));
    expect(sendMessage).toHaveBeenCalledWith({ type: 'mcp_setup_save', draftId: 'pasted-draft',
      selections: [{ key: 'a', action: 'add' }, { key: 'b', action: 'skip' }] });
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'mcp_verify_connection' }));
  });

  it('saves a complete manually entered server through the same background flow with one Save', async () => {
    const input = {
      name: 'Local tools', transport: { type: 'streamable-http', url: 'http://localhost:8765/mcp' },
      auth: { type: 'none' },
    };
    sendMessage.mockImplementation(async message => {
      if (message.type === 'mcp_setup_preview') return { ok: true, value: { draftId: 'manual-draft', rows: [
        { key: 'manual', name: input.name, url: input.transport.url, transport: 'streamable-http', auth: 'none', state: 'ready', headerNames: [], issues: [] },
      ] } };
      if (message.type === 'mcp_setup_save') return { ok: true, value: { rows: [{ key: 'manual', status: 'added' }] } };
    });

    await click(button('settings.mcp.actions.add'));
    for (const [placeholder, value] of [
      ['settings.mcp.form.namePlaceholder', input.name],
      ['settings.mcp.form.urlPlaceholder', input.transport.url],
    ]) {
      const field = document.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
      await act(async () => {
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    await click(button('common.save'));

    expect(sendMessage).toHaveBeenCalledWith({ type: 'mcp_setup_preview', source: { input } });
    expect(sendMessage).toHaveBeenCalledWith({ type: 'mcp_setup_save', draftId: 'manual-draft', selections: [{ key: 'manual', action: 'add' }] });
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'mcp_verify_connection' }));
  });

  it('uploads JSON, leaves a conflicting row skipped by default, and accepts a new name', async () => {
    const text = '{"mcpServers":{"Notes":{"url":"https://notes.invalid/mcp"},"Local":{"command":"example"}}}';
    sendMessage.mockImplementation(async message => {
      if (message.type === 'mcp_setup_preview') return { ok: true, value: { draftId: 'file-draft', rows: [
        { key: 'conflict', name: 'Notes', url: 'https://notes.invalid/mcp', state: 'conflict', auth: 'none', headerNames: [], issues: [] },
        { key: 'local', name: 'Local', state: 'unsupported', auth: 'none', headerNames: [], issues: ['unsupported_transport'] },
      ] } };
      if (message.type === 'mcp_setup_save') return { ok: true, value: { rows: [
        { key: 'conflict', status: 'failed' },
        { key: 'local', status: 'skipped' },
      ] } };
    });

    await click(button('settings.mcp.setup.importJson'));
    await click(button('settings.mcp.setup.uploadJson'));
    const file = new File([text], 'servers.json', { type: 'application/json' });
    const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(picker, 'files', { value: [file] });
    await act(async () => picker.dispatchEvent(new Event('change', { bubbles: true })));

    expect(sendMessage).toHaveBeenCalledWith({ type: 'mcp_setup_preview', source: { text } });
    expect(button('common.save').disabled).toBe(true);
    const conflict = document.querySelector<HTMLSelectElement>('select[aria-label="settings.mcp.setup.conflictFor Notes"]')!;
    await act(async () => {
      for (const option of Array.from(conflict.options)) option.selected = option.value === 'add';
      conflict.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(button('common.save').disabled).toBe(true);
    const rename = document.querySelector<HTMLInputElement>('label input')!;
    await act(async () => {
      rename.value = 'Notes work account';
      rename.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(button('common.save'));
    expect(sendMessage).toHaveBeenCalledWith({ type: 'mcp_setup_save', draftId: 'file-draft',
      selections: [{ key: 'conflict', action: 'add', name: 'Notes work account' }, { key: 'local', action: 'skip' }] });
    expect(document.body.textContent).toContain('settings.mcp.setup.saveFailed Notes work account');
    expect(document.body.textContent).not.toContain('settings.mcp.setup.saved');
  });

  it('separates live status from a previous validation, and offers refresh only when enabled', async () => {
    const fetchedAt = 1_700_000_000_000;
    sendMessage.mockImplementation(async message => {
      if (message.type === 'mcp_status') return { notes: { state: 'reconnecting', connected: false, breaker: 'CLOSED' } };
      if (message.type === 'mcp_catalog') return { notes: { fetchedAt, stale: false, tools: [] } };
    });
    await act(async () => mcpServers.setValue([{
      id: 'notes', name: 'Notes', enabled: true, schemaVersion: 1, createdAt: 0, updatedAt: 0,
      auth: { type: 'none' }, transport: { type: 'streamable-http', url: 'https://notes.invalid/mcp' },
    }]));

    expect(document.body.textContent).toContain('settings.mcp.status.probing');
    expect(document.body.textContent).not.toContain('settings.mcp.status.connected');
    expect(document.querySelector('time')?.getAttribute('dateTime')).toBe('2023-11-14T22:13:20.000Z');
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'mcp_verify_connection' }));
    const refresh = () => document.querySelector<HTMLButtonElement>('[aria-label="settings.mcp.actions.refreshTools"]');
    await click(refresh()!);
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'mcp_verify_connection', serverId: 'notes' }));

    await click(document.querySelector<HTMLElement>('section[aria-labelledby] [role="switch"]')!);
    expect(document.body.textContent).toContain('settings.mcp.status.disconnected');
    expect(refresh()).toBeNull();
    expect(document.querySelector('time')?.getAttribute('dateTime')).toBe('2023-11-14T22:13:20.000Z');
  });

  it('previews an edit against the existing server, then confirms the changed fields without enabling it', async () => {
    const server = {
      id: 'notes', name: 'Notes', enabled: false, schemaVersion: 1 as const, createdAt: 0, updatedAt: 0,
      auth: { type: 'none' as const }, transport: { type: 'sse' as const, url: 'https://notes.invalid/mcp', headers: { 'x-old': 'sensitive' } },
    };
    const listeners = vi.spyOn(chrome.runtime.onMessage, 'addListener');
    setupMcpConfiguration();
    const sender = { id: chrome.runtime.id, url: chrome.runtime.getURL('settings.html') };
    sendMessage.mockImplementation(message => new Promise(resolve => {
      const handled = listeners.mock.calls.some(([listener]) => listener(message, sender, resolve));
      if (!handled) resolve(undefined);
    }));
    await act(async () => mcpServers.setValue([server]));
    await click(document.querySelector<HTMLButtonElement>('[aria-label="settings.mcp.actions.edit"]')!);
    const field = document.querySelector<HTMLInputElement>('input[placeholder="settings.mcp.form.namePlaceholder"]')!;
    await act(async () => {
      field.value = 'Renamed';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const submit = (label: string) => act(async () => {
      button(label).click();
      await sendMessage.mock.results.at(-1)?.value;
    });
    await submit('settings.mcp.setup.preview');
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'mcp_setup_preview', source: expect.objectContaining({
        serverId: 'notes', input: { name: 'Renamed', transport: server.transport, auth: server.auth },
      }),
    }));
    expect(document.body.textContent).toContain('settings.mcp.setup.changed settings.mcp.form.name');
    expect(document.querySelector('input[value="sensitive"]')).toBeNull();

    await submit('common.save');
    expect(sendMessage).toHaveBeenCalledWith({
      type: 'mcp_setup_save', draftId: expect.any(String), selections: [{ key: expect.any(String), action: 'update' }],
    });
    expect(await mcpServers.getValue()).toMatchObject([{ ...server, name: 'Renamed', updatedAt: expect.any(Number) }]);
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'mcp_verify_connection' }));
  });
});
