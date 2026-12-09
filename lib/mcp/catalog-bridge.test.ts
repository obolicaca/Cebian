import { expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { setupMcpBridge } from '@/entrypoints/background/mcp/bridge';
import { addMCPServer } from './store';

it('only answers extension pages and leaves an idle server idle across catalog and status polls', async () => {
  fakeBrowser.reset();
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network'));
  const listeners = vi.spyOn(chrome.runtime.onMessage, 'addListener');
  const server = await addMCPServer({ name: 'Idle', transport: { type: 'streamable-http', url: 'https://fixture.invalid/mcp' } });
  setupMcpBridge();
  function send(type: string, url: string) {
    return new Promise(resolve => {
      const accepted = listeners.mock.calls.some(([listener]) => Boolean(listener({ type }, { id: chrome.runtime.id, url }, resolve)));
      if (!accepted) resolve(undefined);
    });
  }
  for (const type of ['mcp_catalog', 'mcp_status']) {
    expect(await send(type, 'https://fixture.invalid/')).toBeUndefined();
    const expected = type === 'mcp_catalog' ? {} : { [server.id]: { connected: false, breaker: 'CLOSED' } };
    expect(await send(type, chrome.runtime.getURL('settings.html'))).toEqual(expected);
    expect(await send(type, chrome.runtime.getURL('settings.html'))).toEqual(expected);
  }
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(fetch).not.toHaveBeenCalled();
});
