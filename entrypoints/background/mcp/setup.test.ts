import { afterEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { setupMcpConfiguration } from '@/entrypoints/background/mcp/setup';
import { createMcpDraft } from '@/lib/mcp/setup';

afterEach(() => vi.restoreAllMocks());

it('accepts only extension pages and isolates settings from chat-owned drafts', async () => {
  fakeBrowser.reset();
  const listeners = vi.spyOn(chrome.runtime.onMessage, 'addListener');
  setupMcpConfiguration();
  function send(message: unknown, url: string) {
    return new Promise(resolve => {
      const accepted = listeners.mock.calls.some(([listener]) => Boolean(listener(message, { id: chrome.runtime.id, url }, resolve)));
      if (!accepted) resolve(undefined);
    });
  }
  const settings = chrome.runtime.getURL('settings.html');
  const source = { text: '{"name":"Test","url":"https://fixture.invalid/mcp","token":"private-bearer"}' };
  expect(await send({ type: 'mcp_setup_preview', source }, 'https://fixture.invalid')).toBeUndefined();
  const draft = await createMcpDraft(source, 'chat-1');
  expect(await send({ type: 'mcp_setup_cancel', draftId: draft.draftId, owner: 'chat-1' }, settings))
    .toEqual({ ok: false, error: 'draft_unavailable' });
  expect(await send({ type: 'mcp_setup_preview', source }, settings)).toMatchObject({
    ok: true, value: { rows: [{ state: 'ready', auth: 'bearer' }] },
  });
  expect(await send({ type: 'mcp_setup_save', draftId: 'private-bearer' }, settings))
    .toEqual({ ok: false, error: 'draft_unavailable' });
});
