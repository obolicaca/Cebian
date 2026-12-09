import { expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { setupMcpBridge } from '@/entrypoints/background/mcp/bridge';
import { addMCPServer } from './store';
import { mcpServers } from '@/lib/persistence/storage';
import { qwennoteEndpoint, qwennoteSessionKey } from './qwennote-constants';
import { saveVerification, verificationItem, verificationVersion } from './catalog-storage';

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
  vi.spyOn(mcpServers, 'getValue').mockRejectedValueOnce(new Error('storage unavailable'));
  expect(await send('mcp_catalog', chrome.runtime.getURL('settings.html'))).toBeNull();

  // An open settings page already watches local server configs. A live logout
  // or replacement must invalidate its result without subscribing it to credentials.
  for (const action of ['replace', 'delete']) {
    const grant = `oauth:${crypto.randomUUID()}`;
    const id = (await addMCPServer({ name: action, transport: { type: 'streamable-http', url: qwennoteEndpoint } }, grant)).id;
    const credential = { serverId: id, access: 'only-in-session', catalogGrant: grant, expires: Date.now() + 60_000 };
    await chrome.storage.session.set({ [qwennoteSessionKey]: credential });
    const version = verificationVersion((await mcpServers.getValue()).find(s => s.id === id)!);
    expect(await saveVerification(id, version, 'ok', credential)).toBe(true);
    const changed = vi.fn();
    const stop = mcpServers.watch(servers => changed(servers.find(s => s.id === id)?.catalogVersion));
    if (action === 'replace') await chrome.storage.session.set({ [qwennoteSessionKey]: { serverId: id, access: 'unbound', expires: Date.now() + 60_000 } });
    else await chrome.storage.session.remove(qwennoteSessionKey);
    try {
      await vi.waitFor(() => expect(changed).toHaveBeenCalled());
      expect((await mcpServers.getValue()).find(s => s.id === id)?.catalogVersion).not.toBe(grant);
      expect(JSON.stringify(changed.mock.calls)).not.toMatch(/only-in-session|unbound/);
      expect(await verificationItem(id).getValue()).toBeNull();
      expect(await saveVerification(id, version, 'ok', credential)).toBe(false);
    } finally { stop(); }
  }
  expect(fetch).not.toHaveBeenCalled();
});
