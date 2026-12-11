import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { addMCPServer, removeMCPServer, setMCPServerEnabled, updateMCPServer } from './store';
import { mcpServers } from '@/lib/persistence/storage';
import { qwennoteEndpoint, qwennoteSessionKey } from './qwennote-constants';
import { saveVerification, verificationItem, verificationVersion } from './catalog-storage';

let manager: typeof import('./manager');
beforeEach(async () => {
  vi.stubGlobal('chrome', fakeBrowser);
  vi.resetModules();
  manager = await import('./manager');
  vi.spyOn(chrome.permissions.onAdded, 'addListener').mockImplementation(() => {});
  vi.spyOn(chrome.permissions.onAdded, 'removeListener').mockImplementation(() => {});
});

afterEach(async () => {
  await manager.__resetMCPManager();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fakeBrowser.reset();
});

function mcpReply(init: RequestInit | undefined, tools: Array<{ name: string; inputSchema: { type: 'object' } }> = []): Response {
  if (init?.method === 'GET') return new Response(null, { status: 405 });
  const { method, id } = JSON.parse(String(init?.body));
  if (id === undefined) return new Response(null, { status: 202 });
  const result = method === 'initialize' ? {
    protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' },
  } : { tools };
  return Response.json({ jsonrpc: '2.0', id, result });
}

function onlineEvents(): EventTarget {
  const events = new EventTarget();
  vi.stubGlobal('addEventListener', events.addEventListener.bind(events));
  vi.stubGlobal('removeEventListener', events.removeEventListener.bind(events));
  return events;
}

it('discovers a server saved after background startup without opening settings', async () => {
  const methods: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (init?.method === 'GET') return new Response(null, { status: 405 });
    methods.push(JSON.parse(String(init?.body)).method);
    return mcpReply(init);
  });
  const listeners = vi.spyOn(chrome.runtime.onMessage, 'addListener');
  const { setupMcpBridge } = await import('@/entrypoints/background/mcp/bridge');
  setupMcpBridge();
  const server = await addMCPServer({ name: 'Saved', transport: { type: 'streamable-http', url: 'https://fixture.invalid/mcp' } });

  await vi.waitFor(() => expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/list']));
  const status = await new Promise(resolve => {
    expect(listeners.mock.calls.some(([listener]) => listener({ type: 'mcp_status' }, {
      id: chrome.runtime.id, url: chrome.runtime.getURL('settings.html'),
    }, resolve))).toBe(true);
  });
  expect(status).toEqual({
    [server.id]: { state: 'connected', connected: true, breaker: 'CLOSED', lastValidatedAt: expect.any(Number) },
  });
});

it.each(['streamable-http', 'sse'] as const)('blocks credentialed %s redirects before any request reaches the other origin', async type => {
  const config = await addMCPServer({
    name: 'Protected', transport: { type, url: 'https://fixture.invalid/mcp', headers: { 'X-API-Key': 'local-fixture' } },
  });
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    // A browser follows by default and makes manual redirect responses opaque.
    if (!init?.redirect || init.redirect === 'follow') {
      throw new Error('follow would send the credential to a different origin');
    }
    return new Response(null, { status: 307, headers: { location: 'https://other.invalid/mcp' } });
  });
  await expect(manager.getMCPManager().verifyConnection(config.id)).rejects.toThrow(/redirect.*final endpoint/i);
  expect(wire).toHaveBeenCalledTimes(1);
  expect(wire.mock.calls[0]?.[1]?.redirect).toBe('manual');
  expect(new Headers(wire.mock.calls[0]?.[1]?.headers).get('X-API-Key')).toBe('local-fixture');
});

it('does not follow an automatic redirect from an anonymous MCP endpoint', async () => {
  const config = await addMCPServer({ name: 'Anonymous', transport: { type: 'streamable-http', url: 'https://fixture.invalid/mcp' } });
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    expect(init?.redirect).toBe('manual');
    return new Response(null, { status: 307, headers: { location: 'https://other.invalid/mcp' } });
  });
  await expect(manager.getMCPManager().verifyConnection(config.id)).rejects.toThrow(/final endpoint/i);
  expect(wire).toHaveBeenCalledTimes(1);
});

it.each(['streamable-http', 'sse'] as const)('marks an ordinary HTML page as needing endpoint correction for %s', async type => {
  const config = await addMCPServer({ name: 'HTML', transport: { type, url: 'https://fixture.invalid/mcp' } });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('<html>Regular web page</html>', {
    headers: { 'Content-Type': 'text/html' },
  }));
  const mcp = manager.getMCPManager();
  await mcp.start();
  await vi.waitFor(async () => expect(await mcp.getStatus(config.id)).toMatchObject({ state: 'needs_attention', error: 'endpoint' }));
  expect((await mcp.getStatus(config.id))?.nextRetryAt).toBeUndefined();
});

it('also blocks opaque redirects when an anonymous HTTP server assigned a session ID', async () => {
  const config = await addMCPServer({ name: 'Session', transport: { type: 'streamable-http', url: 'https://fixture.invalid/mcp' } });
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (String(init?.body).includes('"tools/list"')) {
      expect(new Headers(init?.headers).get('mcp-session-id')).toBe('fixture-session');
      expect(init?.redirect).toBe('manual');
      const response = new Response();
      Object.defineProperty(response, 'type', { value: 'opaqueredirect' });
      return response;
    }
    const response = mcpReply(init);
    if (String(init?.body).includes('"initialize"')) response.headers.set('mcp-session-id', 'fixture-session');
    return response;
  });
  await expect(manager.getMCPManager().verifyConnection(config.id)).rejects.toThrow(/final endpoint/i);
  expect(wire.mock.calls.every(([url]) => new URL(String(url)).origin === 'https://fixture.invalid')).toBe(true);
});

it('rejects an SSE endpoint announcement on another origin without sending a POST', async () => {
  const config = await addMCPServer({
    name: 'SSE', transport: { type: 'sse', url: 'https://fixture.invalid/sse', headers: { 'X-API-Key': 'local-fixture' } },
  });
  const wire = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(
    'event: endpoint\ndata: https://other.invalid/messages\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  ));
  await expect(manager.getMCPManager().verifyConnection(config.id)).rejects.toThrow(/final endpoint/i);
  expect(wire).toHaveBeenCalledTimes(1);
  expect(wire.mock.calls[0]?.[1]?.method ?? 'GET').toBe('GET');
});

it('honors Retry-After across worker restarts and wakes from the retry alarm', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = Math.floor(Date.now() / 1000) * 1000, retryAt = start + 420_000;
  vi.setSystemTime(start);
  const events = onlineEvents();
  const config = await addMCPServer({ name: 'Limited', transport: { type: 'streamable-http', url: 'https://fixture.invalid/mcp' } });
  const wire = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': new Date(retryAt).toUTCString() } }))
    .mockImplementation(async (_url, init) => mcpReply(init));
  const alarms = vi.spyOn(chrome.alarms.onAlarm, 'addListener');
  const create = vi.spyOn(chrome.alarms, 'create');

  await manager.getMCPManager().start();
  await vi.waitFor(async () => {
    expect(await manager.getMCPManager().getStatus(config.id)).toMatchObject({ state: 'reconnecting', error: 'retry', nextRetryAt: retryAt });
    expect(create).toHaveBeenCalledWith(expect.any(String), { when: retryAt });
  });
  expect(wire).toHaveBeenCalledTimes(1);
  await manager.__resetMCPManager();
  vi.setSystemTime(retryAt - 1);
  await manager.getMCPManager().start();
  events.dispatchEvent(new Event('online'));
  await expect(manager.getMCPManager().verifyConnection(config.id)).rejects.toThrow();
  await expect(manager.getMCPManager().getTools(config.id)).rejects.toThrow();
  expect(wire).toHaveBeenCalledTimes(1);
  vi.setSystemTime(retryAt);
  const name = create.mock.lastCall?.[0];
  const onAlarm = alarms.mock.lastCall?.[0];
  expect(name).toBeDefined();
  expect(onAlarm).toBeDefined();
  onAlarm!({ name: name!, scheduledTime: retryAt, persistAcrossSessions: false });
  await vi.waitFor(async () => expect(await manager.getMCPManager().getStatus(config.id)).toMatchObject({ state: 'connected' }));
  expect(wire.mock.calls.filter(([, init]) => String(init?.body).includes('"initialize"'))).toHaveLength(2);
});

it('drops live availability on transport loss and reconnects early when the network returns', async () => {
  const events = onlineEvents();
  const config = await addMCPServer({ name: 'Persistent', transport: { type: 'streamable-http', url: 'https://fixture.invalid/mcp' } });
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let streamSignal!: AbortSignal;
  const methods: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (init?.method === 'GET') {
      streamSignal = init.signal!;
      return new Response(new ReadableStream({ start: controller => { stream = controller; } }),
        { headers: { 'content-type': 'text/event-stream' } });
    }
    methods.push(JSON.parse(String(init?.body)).method);
    return mcpReply(init);
  });
  const mcp = manager.getMCPManager();
  await mcp.start();
  const simultaneous = [mcp.getTools(config.id), mcp.verifyConnection(config.id)];
  await expect(Promise.all(simultaneous)).resolves.toEqual([[], []]);
  expect(methods.filter(method => method === 'initialize')).toHaveLength(1);
  expect(methods.filter(method => method === 'tools/list')).toHaveLength(1);
  const online = await mcp.getStatus(config.id);
  const disconnectedStream = streamSignal;
  stream.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","id":999,"result":{}}\n\n'));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(await mcp.getStatus(config.id)).toMatchObject({ state: 'connected' });

  stream.error(new TypeError('network offline'));
  await vi.waitFor(async () => expect(await mcp.getStatus(config.id)).toMatchObject({
    state: 'reconnecting', connected: false, error: 'connection', lastValidatedAt: online?.lastValidatedAt,
  }));
  expect(disconnectedStream.aborted).toBe(true);
  await expect(mcp.getTools(config.id)).rejects.toThrow();
  expect(methods.filter(method => method === 'initialize')).toHaveLength(1);

  events.dispatchEvent(new Event('online'));
  await vi.waitFor(async () => expect(await mcp.getStatus(config.id)).toMatchObject({ state: 'connected' }));
  expect(methods.filter(method => method === 'initialize')).toHaveLength(2);
});

it('restores a legacy enabled server with an empty custom header', async () => {
  const server = await addMCPServer({ name: 'Legacy', transport: { type: 'streamable-http', url: 'https://fixture.invalid/mcp' } });
  await mcpServers.setValue([{ ...server, transport: { ...server.transport, headers: { 'X-Legacy': '' } } }]);
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    expect(new Headers(init?.headers).get('X-Legacy')).toBe('');
    return mcpReply(init);
  });
  const mcp = manager.getMCPManager();
  await mcp.start();
  await expect(mcp.getTools(server.id)).resolves.toEqual([]);
  expect(await mcp.getStatus(server.id)).toMatchObject({ state: 'connected' });
  expect(wire.mock.calls.filter(([, init]) => String(init?.body).includes('"initialize"'))).toHaveLength(1);
});

it('never starts incomplete or disabled setups and automatically rechecks completed credentials', async () => {
  const disabled = await addMCPServer({ name: 'Disabled', enabled: false, transport: { type: 'streamable-http', url: 'https://fixture.invalid/disabled' } });
  const complete = await addMCPServer({ name: 'Protected', transport: { type: 'streamable-http', url: 'https://fixture.invalid/mcp' } });
  const incomplete = (await mcpServers.getValue()).find(row => row.id === complete.id)!;
  await mcpServers.setValue([disabled, { ...incomplete, auth: { type: 'bearer', token: '' } }]);
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (new Headers(init?.headers).get('authorization') !== 'Bearer valid') return new Response(null, { status: 401 });
    return mcpReply(init);
  });

  const mcp = manager.getMCPManager();
  await mcp.start();
  expect(await mcp.getStatus(disabled.id)).toMatchObject({ state: 'disconnected' });
  expect(await mcp.getStatus(complete.id)).toMatchObject({ state: 'incomplete' });
  await expect(mcp.verifyConnection(complete.id)).rejects.toThrow();
  expect(wire).not.toHaveBeenCalled();
  await updateMCPServer(complete.id, { auth: { type: 'bearer', token: 'bad' } });
  await vi.waitFor(async () => expect(await mcp.getStatus(complete.id)).toMatchObject({ state: 'needs_attention', error: 'auth' }));
  await manager.__resetMCPManager();
  await manager.getMCPManager().start();
  await expect(manager.getMCPManager().getTools(complete.id)).rejects.toThrow();
  expect(wire).toHaveBeenCalledTimes(1);
  await updateMCPServer(complete.id, { auth: { type: 'bearer', token: 'valid' } });
  await vi.waitFor(async () => expect(await manager.getMCPManager().getStatus(complete.id)).toMatchObject({ state: 'connected' }));
});

it('resumes a supported OAuth server only after its existing authorization becomes available', async () => {
  const grant = `oauth:${crypto.randomUUID()}`;
  const config = await addMCPServer({
    name: 'Qwen', transport: { type: 'streamable-http', url: qwennoteEndpoint },
  }, grant);
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-grant');
    return mcpReply(init);
  });
  const mcp = manager.getMCPManager();
  await mcp.start();
  await vi.waitFor(async () => expect(await mcp.getStatus(config.id)).toMatchObject({ state: 'needs_attention', error: 'auth' }));
  expect(wire).not.toHaveBeenCalled();

  await chrome.storage.session.set({
    [qwennoteSessionKey]: { serverId: config.id, access: 'fixture-grant', catalogGrant: grant, expires: Date.now() + 60_000 },
  });
  await expect(mcp.verifyConnection(config.id)).resolves.toEqual([]);
  expect(wire.mock.calls.filter(([, init]) => String(init?.body).includes('"initialize"'))).toHaveLength(1);
  await chrome.storage.session.remove(qwennoteSessionKey);
  await vi.waitFor(async () => expect(await mcp.getStatus(config.id)).toMatchObject({ state: 'needs_attention', error: 'auth' }));
  expect(wire.mock.calls.filter(([, init]) => String(init?.body).includes('"initialize"'))).toHaveLength(1);
});

it.each(['disable', 'delete', 'reconfigure'] as const)('terminates only the old Streamable HTTP session on %s', async action => {
  const endpoint = 'https://fixture.invalid/mcp/?account=old';
  const replacement = 'https://replacement.invalid/mcp';
  const config = await addMCPServer({
    name: 'Stateful', auth: { type: 'bearer', token: 'old-fixture' },
    transport: { type: 'streamable-http', url: endpoint, headers: { 'X-Account': 'old' } },
  });
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (init?.method === 'DELETE') {
      return new Response(null, { status: 307, headers: { Location: 'https://redirect.invalid/mcp' } });
    }
    const response = mcpReply(init);
    if (String(init?.body).includes('"initialize"') && String(url) === endpoint) response.headers.set('mcp-session-id', 'old-session');
    return response;
  });
  const mcp = manager.getMCPManager();
  await mcp.start();
  await mcp.getTools(config.id);

  if (action === 'disable') await setMCPServerEnabled(config.id, false);
  if (action === 'delete') await removeMCPServer(config.id);
  if (action === 'reconfigure') await updateMCPServer(config.id, {
    transport: { url: replacement, headers: { 'X-Account': 'new' } }, auth: { type: 'bearer', token: 'new-fixture' },
  });

  const deletes = () => wire.mock.calls.filter(([, init]) => init?.method === 'DELETE');
  await vi.waitFor(() => expect(deletes()).toHaveLength(1));
  const [[url, init]] = deletes();
  expect(String(url)).toBe(endpoint);
  expect(init?.redirect).toBe('error');
  expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
    authorization: 'Bearer old-fixture',
    'mcp-protocol-version': '2025-11-25',
    'mcp-session-id': 'old-session',
    'x-account': 'old',
  });
  if (action === 'reconfigure') await mcp.getTools(config.id);
  expect(wire.mock.calls.filter(([url, init]) => String(url) === endpoint && init?.method === 'POST')).toHaveLength(3);
  expect(wire.mock.calls.some(([url]) => String(url).includes('redirect.invalid'))).toBe(false);
  expect(deletes()).toHaveLength(1);
});

it('skips cleanup when a same-origin redirect issued the session at a different endpoint', async () => {
  const original = 'https://fixture.invalid/original';
  const config = await addMCPServer({ name: 'Redirected', transport: { type: 'streamable-http', url: original } });
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(init?.body).includes('"initialize"') && String(url) === original) {
      return new Response(null, { status: 307, headers: { Location: '/resolved' } });
    }
    const response = mcpReply(init);
    if (init?.method === 'POST') response.headers.set('mcp-session-id', 'redirected-session');
    return response;
  });
  const mcp = manager.getMCPManager();
  await mcp.start();
  await mcp.getTools(config.id);
  await removeMCPServer(config.id);
  expect(await mcp.getStatus(config.id)).toBeUndefined();
  expect(wire.mock.calls.some(([url]) => String(url) === 'https://fixture.invalid/resolved')).toBe(true);
  expect(wire.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
});

it('does not terminate an OAuth session when publishing a replacement grant invalidates the old binding', async () => {
  const oldGrant = `oauth:${crypto.randomUUID()}`;
  const config = await addMCPServer({ name: 'Qwen', transport: { type: 'streamable-http', url: qwennoteEndpoint } }, oldGrant);
  await chrome.storage.session.set({
    [qwennoteSessionKey]: { serverId: config.id, access: 'old-grant', catalogGrant: oldGrant, expires: Date.now() + 60_000 },
  });
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (init?.method === 'DELETE') return new Response(null, { status: 200 });
    const response = mcpReply(init);
    if (String(init?.body).includes('"initialize"')) response.headers.set('mcp-session-id', 'old-oauth-session');
    return response;
  });
  const mcp = manager.getMCPManager();
  await mcp.start();
  await mcp.getTools(config.id);

  await updateMCPServer(config.id, {}, `oauth:${crypto.randomUUID()}`);
  await vi.waitFor(async () => expect(await mcp.getStatus(config.id)).toMatchObject({ state: 'needs_attention', error: 'auth' }));
  expect(wire.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
});

it('aborts a hung DELETE before bringing up a same-origin replacement session', async () => {
  const config = await addMCPServer({ name: 'Stateful', transport: { type: 'streamable-http', url: 'https://fixture.invalid/mcp' } });
  let cleanupSignal: AbortSignal | null | undefined;
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (init?.method === 'DELETE') {
      cleanupSignal = init.signal;
      return new Promise(() => {});
    }
    const response = mcpReply(init);
    if (String(init?.body).includes('"initialize"')) response.headers.set('mcp-session-id', 'fixture-session');
    return response;
  });
  const initializations = () => wire.mock.calls.filter(([, init]) => String(init?.body).includes('"initialize"'));
  const mcp = manager.getMCPManager();
  await mcp.start();
  await mcp.getTools(config.id);
  await setMCPServerEnabled(config.id, false);
  await vi.waitFor(() => expect(cleanupSignal).toBeDefined());
  expect(await mcp.getStatus(config.id)).toMatchObject({ state: 'disconnected' });
  await setMCPServerEnabled(config.id, true);

  const restarted = mcp.getTools(config.id);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(initializations()).toHaveLength(1);
  await expect(restarted).resolves.toEqual([]);
  expect(cleanupSignal?.aborted).toBe(true);
  expect(initializations()).toHaveLength(2);
  expect(wire.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
});

it('skips remote deletion while another same-origin session is active', async () => {
  const first = await addMCPServer({ name: 'First', transport: { type: 'streamable-http', url: 'https://fixture.invalid/first' } });
  const second = await addMCPServer({ name: 'Second', transport: { type: 'streamable-http', url: 'https://fixture.invalid/second' } });
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const response = mcpReply(init);
    if (String(init?.body).includes('"initialize"')) response.headers.set('mcp-session-id', 'shared-fixture-session');
    return response;
  });
  const mcp = manager.getMCPManager();
  await mcp.start();
  await Promise.all([mcp.getTools(first.id), mcp.getTools(second.id)]);
  await removeMCPServer(first.id);
  expect(await mcp.getStatus(first.id)).toBeUndefined();
  expect(await mcp.getStatus(second.id)).toMatchObject({ state: 'connected' });
  expect(wire.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
});

it('cancels an active refresh and rejects old handles across a persisted disable and reenable', async () => {
  const config = await addMCPServer({ name: 'Disable me', transport: { type: 'streamable-http', url: 'https://fixture.invalid/mcp' } });
  const tool = { name: 'echo', inputSchema: { type: 'object' as const } };
  let held!: { signal: AbortSignal; respond: () => void };
  let hangDiscovery = false;
  const wire = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const response = mcpReply(init, [tool]);
    if (hangDiscovery && String(init?.body).includes('"tools/list"')) {
      return new Promise(resolve => { held = { signal: init!.signal!, respond: () => resolve(response) }; });
    }
    return response;
  });
  const mcp = manager.getMCPManager();
  await mcp.start();
  const [{ server: oldHandle }] = await mcp.getAllTools();
  await updateMCPServer(config.id, { name: 'Renamed' });
  await expect(mcp.getTools(config.id)).resolves.toHaveLength(1);
  expect(wire.mock.calls.filter(([, init]) => String(init?.body).includes('"initialize"'))).toHaveLength(1);

  hangDiscovery = true;
  const stale = expect(mcp.verifyConnection(config.id)).rejects.toThrow(/reconfigured or removed/);
  await vi.waitFor(() => expect(held).toBeDefined());
  await setMCPServerEnabled(config.id, false);
  await stale;
  expect(held.signal.aborted).toBe(true);
  held.respond();
  expect(await mcp.getStatus(config.id)).toMatchObject({ state: 'disconnected' });
  expect(await mcp.getEnabledServers()).toEqual([]);
  hangDiscovery = false;
  await setMCPServerEnabled(config.id, true);
  await vi.waitFor(async () => expect(await mcp.getStatus(config.id)).toMatchObject({ state: 'connected' }));
  await expect(mcp.callTool(config.id, 'echo', {}, oldHandle)).rejects.toThrow(/connection changed/);
  expect(wire.mock.calls.some(([, init]) => String(init?.body).includes('"tools/call"'))).toBe(false);
  expect(wire.mock.calls.filter(([, init]) => String(init?.body).includes('"initialize"'))).toHaveLength(2);
});

it('only answers extension pages and leaves an idle server idle across catalog and status polls', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network'));
  const listeners = vi.spyOn(chrome.runtime.onMessage, 'addListener');
  const server = await addMCPServer({ name: 'Idle', enabled: false, transport: { type: 'streamable-http', url: 'https://fixture.invalid/mcp' } });
  const { setupMcpBridge } = await import('@/entrypoints/background/mcp/bridge');
  setupMcpBridge();
  function send(type: string, url: string) {
    return new Promise(resolve => {
      const accepted = listeners.mock.calls.some(([listener]) => Boolean(listener({ type }, { id: chrome.runtime.id, url }, resolve)));
      if (!accepted) resolve(undefined);
    });
  }
  for (const type of ['mcp_catalog', 'mcp_status']) {
    expect(await send(type, 'https://fixture.invalid/')).toBeUndefined();
    const expected = type === 'mcp_catalog' ? {} : { [server.id]: { state: 'disconnected', connected: false, breaker: 'CLOSED' } };
    expect(await send(type, chrome.runtime.getURL('settings.html'))).toEqual(expected);
    expect(await send(type, chrome.runtime.getURL('settings.html'))).toEqual(expected);
  }
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(fetch).not.toHaveBeenCalled();
  const { mcpServers: bridgeServers } = await import('./catalog-storage');
  vi.spyOn(bridgeServers, 'getValue').mockRejectedValueOnce(new Error('storage unavailable'));
  expect(await send('mcp_catalog', chrome.runtime.getURL('settings.html'))).toBeNull();

  // An open settings page already watches local server configs. A live logout
  // or replacement must invalidate its result without subscribing it to credentials.
  manager.getMCPManager().setConnectGate(() => new Promise(() => {}));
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
