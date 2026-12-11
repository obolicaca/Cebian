import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { mcpServers, type MCPServerConfig } from '@/lib/persistence/storage';
import { __resetMCPManager, getMCPManager } from './manager';
import { readCatalog, type MCPCatalog } from './catalog';
import type { MCPTool } from './client';
import { addMCPServer, updateMCPServer, removeMCPServer, setMCPServerEnabled } from './store';
import { qwennoteEndpoint, qwennoteSessionKey } from './qwennote-constants';
import { collectStorage } from '@/lib/backup/sources/storage';

// 用可控的假 client 替换真实的 MCP 连接：connect 由测试手动放行或失败，便于构造
// 「连接进行中配置被改 / 被删」这类时序。
const { clients, FakeClient } = vi.hoisted(() => {
  class FakeClient {
    connected = false;
    private settle?: { resolve: () => void; reject: (err: Error) => void };
    readonly connect = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          this.settle = {
            resolve: () => {
              this.connected = true;
              resolve();
            },
            reject,
          };
        }),
    );
    readonly close = vi.fn(async () => {
      this.connected = false;
    });
    readonly listTools = vi.fn(async (): Promise<MCPTool[]> => [{ name: 'echo', inputSchema: { type: 'object' } }]);

    constructor(readonly config: MCPServerConfig) {
      clients.push(this);
    }

    isConnected(): boolean {
      return this.connected;
    }

    finishConnect(): void {
      this.settle!.resolve();
    }

    failConnect(message: string): void {
      this.settle!.reject(new Error(message));
    }
  }
  const clients: FakeClient[] = [];
  return { clients, FakeClient };
});

vi.mock('./client', () => ({ MCPClient: FakeClient }));

function server(overrides: Partial<MCPServerConfig> = {}): MCPServerConfig {
  return {
    id: 's1',
    name: 'S1',
    enabled: true,
    transport: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
    auth: { type: 'none' },
    schemaVersion: 1,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

/** 等第 index 个 client 被建出来并开始 connect（排在 init 与节流检查之后）。 */
async function connectStarted(index: number): Promise<InstanceType<typeof FakeClient>> {
  await vi.waitFor(() => expect(clients[index]?.connect).toHaveBeenCalled());
  return clients[index]!;
}

function snapshotFor(catalog: MCPCatalog, id = 's1') {
  const entry = catalog[id];
  if (!entry || entry === 'legacy_protected') throw new Error(`Expected a verified snapshot for ${id}`);
  return entry;
}

beforeEach(async () => {
  await __resetMCPManager();
  fakeBrowser.reset();
  clients.length = 0;
  vi.useRealTimers();
});

it('allows chat to join discovery when a save returns before the config watch runs', async () => {
  const watch = mcpServers.watch;
  let reconcile!: () => void;
  const deferred = vi.spyOn(mcpServers, 'watch').mockImplementationOnce(callback => watch((next, previous) => {
    reconcile = () => callback(next, previous);
  }));
  try {
    const manager = getMCPManager();
    await manager.init();
    const saved = await addMCPServer({ name: 'Just saved', transport: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' } });
    const outcomes = Promise.allSettled([manager.getTools(saved.id), manager.verifyConnection(saved.id)]);
    await vi.waitFor(() => expect(reconcile).toBeDefined());
    await new Promise(resolve => setTimeout(resolve, 0));
    reconcile();
    await vi.waitFor(() => expect(clients[0]?.connect).toHaveBeenCalled());
    clients[0].finishConnect();
    expect(await outcomes).toEqual([
      { status: 'fulfilled', value: [{ name: 'echo', inputSchema: { type: 'object' } }] },
      { status: 'fulfilled', value: [{ name: 'echo', inputSchema: { type: 'object' } }] },
    ]);
    expect(clients[0].connect).toHaveBeenCalledTimes(1);
    expect(clients[0].listTools).toHaveBeenCalledTimes(1);
  } finally {
    deferred.mockRestore();
  }
});

it('reads only completed discovery offline after a worker restart, including App-only tools', async () => {
  await mcpServers.setValue([server(), server({ id: 'never-discovered' })]);
  expect(await readCatalog()).toEqual({});
  const discovery = getMCPManager().getTools('s1');
  const client = await connectStarted(0);
  client.listTools.mockResolvedValueOnce([
    { name: 'search', description: 'Find notes', inputSchema: { type: 'object' } },
    { name: 'preview', inputSchema: { type: 'object' }, _meta: { ui: { visibility: ['app'] } } },
  ]);
  client.finishConnect();
  await discovery;
  await __resetMCPManager();
  expect(await readCatalog()).toEqual({ s1: { fetchedAt: expect.any(Number), stale: false, tools: [
    { name: 'search', description: 'Find notes', modelVisible: true },
    { name: 'preview', description: '', modelVisible: false },
  ] } });
  expect(clients).toHaveLength(2);
});

it('persists bounded plain descriptions, never schemas, arbitrary metadata, or authorization URLs', async () => {
  await mcpServers.setValue([server()]);
  const discovery = getMCPManager().getTools('s1');
  const client = await connectStarted(0);
  client.listTools.mockResolvedValueOnce([{
    name: 'find', description: '<b>Find</b>\u0000 records at https://fixture.invalid/authorize?code=private',
    inputSchema: { type: 'object', properties: { example: 'private-schema' } }, _meta: { misc: 'private-meta' },
  }, { name: 'long', description: 'x'.repeat(2000), inputSchema: { type: 'object' } }]);
  client.finishConnect();
  await discovery;
  const snapshot = snapshotFor(await readCatalog());
  expect(snapshot.tools[0].description).toBe('Find records at');
  expect(snapshot.tools[1].description.length).toBeLessThanOrEqual(1024);
  expect(JSON.stringify(await fakeBrowser.storage.local.get(null))).not.toMatch(/private-schema|private-meta|code=private/);
});

it('ignores an invalid local record without poisoning another source or exporting catalog data', async () => {
  await mcpServers.setValue([server({ auth: { type: 'bearer', token: 'mock-local-only' } }), server({ id: 's2' })]);
  const pending = [getMCPManager().getTools('s1'), getMCPManager().getTools('s2')];
  (await connectStarted(0)).finishConnect(); (await connectStarted(1)).finishConnect();
  await Promise.all(pending);
  // Simulate corrupted storage independently of the production write API.
  const key = 'mcp.catalog:s1';
  const before = (await fakeBrowser.storage.local.get(key))[key];
  if (!before || typeof before !== 'object') throw new Error('Discovery did not seed a record');
  await fakeBrowser.storage.local.set({ [key]: { ...before, fetchedAt: 8_640_000_000_000_001 } });
  expect(Object.keys(await readCatalog())).toEqual(['s2']);
  await fakeBrowser.storage.local.set({ [key]: { ...before, tools: [{ name: 'secret-payload', description: {}, modelVisible: true }] } });
  const catalog = await readCatalog();
  expect(Object.keys(catalog)).toEqual(['s2']);
  await fakeBrowser.storage.local.set({ [key]: { ...before, tools: [{ name: 'find', description: 'echo mock-local-only', modelVisible: true }] } });
  expect(Object.keys(await readCatalog())).toEqual(['s2']);
  expect(JSON.stringify(await collectStorage({ settings: true, credentials: true }))).not.toMatch(/mcp\.catalog|secret-payload|"echo"/);
});

it('does not persist credentials echoed in a raw name or an OAuth description', async () => {
  const access = 'mockOpaqueCredential', grant = `oauth:${crypto.randomUUID()}`;
  await fakeBrowser.storage.session.set({ [qwennoteSessionKey]: { serverId: 'oauth', access, expires: Date.now() + 60_000, catalogGrant: grant } });
  await mcpServers.setValue([server({ transport: { type: 'sse', url: 'https://fixture.invalid', headers: { Authorization: 'Bearer mockHeaderSecret' } } }),
    server({ id: 'oauth', transport: { type: 'streamable-http', url: qwennoteEndpoint } }), server({ id: 'other' })], { id: 'oauth', grant });
  const discovery = getMCPManager().getAllTools();
  const first = await connectStarted(0), oauth = await connectStarted(1);
  first.listTools.mockResolvedValueOnce([{ name: 'find_mockHeaderSecret', inputSchema: { type: 'object' } }]);
  oauth.listTools.mockResolvedValueOnce([{ name: 'find', description: `Find ${access}`, inputSchema: { type: 'object' } }]);
  for (const client of clients) client.finishConnect();
  await discovery;
  const catalog = await readCatalog();
  expect(catalog.s1).toBeUndefined();
  expect(snapshotFor(catalog, 'oauth').tools[0].description).toBe('');
  const sessionRead = vi.spyOn(chrome.storage.session, 'get').mockRejectedValueOnce(new Error('session storage unavailable'));
  try { expect(await readCatalog()).toEqual({ oauth: null, other: catalog.other }); } finally { sessionRead.mockRestore(); }
});

it('keeps ordinary tools despite benign headers but redacts URL credentials, custom headers and email echoes', async () => {
  await mcpServers.setValue([server({ transport: { type: 'sse', url: 'https://mockUser:pass%40word@fixture.invalid/?access_token=queryValue&other=opaque+fragment',
    headers: { Accept: '*/*', 'Content-Type': 'application/json', 'Accept-Language': 'en', 'X-Unknown': 'customValue' } } })]);
  const run = getMCPManager().getTools('s1');
  const client = await connectStarted(0);
  const labels = ['Open entries in en', 'mockUser', 'pass@word', 'queryValue', 'customValue', 'fixture@example.test', 'opaque+fragment'];
  client.listTools.mockResolvedValueOnce(labels.map((description, i) => ({ name: `entry_${i}`, description, inputSchema: { type: 'object' } })));
  client.finishConnect(); await run;
  expect(snapshotFor(await readCatalog()).tools.map(t => t.description)).toEqual([labels[0], '', '', '', '', '', '']);
});

it('keeps a separately configured authorization header at the Qwen endpoint independent of OAuth', async () => {
  await fakeBrowser.storage.session.set({ [qwennoteSessionKey]: { serverId: 'other', access: 'fixture', catalogGrant: `oauth:${crypto.randomUUID()}`, expires: Date.now() + 60_000 } });
  await mcpServers.setValue([server({ transport: { type: 'sse', url: qwennoteEndpoint, headers: { authorization: 'Bearer independent', Accept: 'application/vnd.private-project+json', 'Accept-Language': 'en-acme-labs' } } })]);
  const run = getMCPManager().getTools('s1');
  const client = await connectStarted(0);
  client.listTools.mockResolvedValueOnce(['Example: application/vnd.private-project+json', 'Example: en-acme-labs'].map((description, i) => ({ name: `list${i}`, description, inputSchema: { type: 'object' } })));
  client.finishConnect(); await run;
  expect(snapshotFor(await readCatalog()).tools.map(t => t.description)).toEqual(['', '']);
});

it.each(['Token', 'Custom-Scheme'])('redacts the opaque part of Authorization: %s from catalog text', async scheme => {
  await mcpServers.setValue([server({ transport: { type: 'sse', url: 'https://fixture.invalid/mcp', headers: { authorization: `${scheme} opaqueFieldValue` } } })]);
  const run = getMCPManager().getTools('s1');
  const client = await connectStarted(0);
  client.listTools.mockResolvedValueOnce([{ name: 'lookup', title: 'Owner opaqueFieldValue', description: 'Echo opaqueFieldValue', inputSchema: { type: 'object' } }]);
  client.finishConnect(); await run;
  expect((await readCatalog()).s1).toMatchObject({ tools: [{ name: 'lookup', description: '', modelVisible: true }] });
  expect(JSON.stringify(await fakeBrowser.storage.local.get('mcp.catalog:s1'))).not.toContain('opaqueFieldValue');
});

it('reports protected legacy discovery without reconnecting, rewriting credentials or persisting unbound history', async () => {
  const credential = { serverId: 's1', access: 'pre-upgrade', expires: Date.now() + 60_000 };
  await fakeBrowser.storage.session.set({ [qwennoteSessionKey]: credential });
  await mcpServers.setValue([server({ transport: { type: 'streamable-http', url: qwennoteEndpoint } }), server({ id: 'unknown' })]);
  // Simulate an existing chat completing discovery. A subsequent settings read must not reuse it without proof.
  const run = getMCPManager().getTools('s1');
  const client = await connectStarted(0); client.finishConnect(); await run;
  expect(await readCatalog()).toEqual({ s1: 'legacy_protected' });
  expect(client.connect).toHaveBeenCalledTimes(1);
  expect(client.listTools).toHaveBeenCalledTimes(1);
  expect(await fakeBrowser.storage.local.get('mcp.catalog:s1')).toEqual({});
  expect((await fakeBrowser.storage.session.get(qwennoteSessionKey))[qwennoteSessionKey]).toEqual(credential);
});

it.each(['account@example.test', 'account%40example.test', 'prefix_endpointSecret'])('never persists a sensitive raw tool identity: %s', async name => {
  await mcpServers.setValue([server({ transport: { type: 'sse', url: 'https://fixture.invalid/mcp?key=endpointSecret' } })]);
  const run = getMCPManager().getTools('s1');
  const client = await connectStarted(0);
  client.listTools.mockResolvedValueOnce([{ name, inputSchema: { type: 'object' } }]);
  client.finishConnect(); await run;
  expect(await readCatalog()).toEqual({});
  expect(await fakeBrowser.storage.local.get('mcp.catalog:s1')).toEqual({});
});

it('projects a bounded, safe source title, falling back to raw identity for a private title', async () => {
  await mcpServers.setValue([server()]);
  const discovery = getMCPManager().getTools('s1');
  const client = await connectStarted(0);
  client.listTools.mockResolvedValueOnce(['<b>Find records</b>', 'owner@example.org', 'x'.repeat(500)].map((title, i) => ({
    name: `lookup_${i}`, title, inputSchema: { type: 'object' },
  })));
  client.finishConnect(); await discovery;
  const tools = snapshotFor(await readCatalog()).tools;
  expect(tools.map(t => t.displayName ?? t.name)).toEqual(['Find records', 'lookup_1', 'x'.repeat(128)]);
});

describe('MCPManager 连接期间配置变化', () => {
  it('late completion from the removed client cannot replace the new empty result or reach chat', async () => {
    await mcpServers.setValue([server()]);
    const manager = getMCPManager();
    const old = expect(manager.getTools('s1')).rejects.toThrow(/reconfigured or removed/);
    const first = await connectStarted(0);
    let finish!: (tools: MCPTool[]) => void;
    first.listTools.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    first.finishConnect();
    await vi.waitFor(() => expect(finish).toBeDefined());
    await updateMCPServer('s1', { transport: { url: 'https://replacement.invalid/mcp' } });
    await vi.waitFor(() => expect(clients.length).toBe(2));
    const current = manager.getTools('s1');
    const second = await connectStarted(1);
    second.listTools.mockResolvedValueOnce([]);
    second.finishConnect();
    await current;
    finish([{ name: 'obsolete', inputSchema: { type: 'object' } }]);
    await old;
    expect(snapshotFor(await readCatalog()).tools).toEqual([]);
  });
  it('keeps verified offline history after expiry/restart, but not after replacement or disconnect', async () => {
    vi.stubGlobal('chrome', { storage: fakeBrowser.storage });
    try {
      const credential = { serverId: 's1', access: 'fixture-A', expires: Date.now() + 60_000, catalogGrant: `oauth:${crypto.randomUUID()}` };
      await fakeBrowser.storage.session.set({ [qwennoteSessionKey]: credential });
      await mcpServers.setValue([server({ transport: { type: 'streamable-http', url: qwennoteEndpoint } })], { id: 's1', grant: credential.catalogGrant });
      const first = getMCPManager().verifyConnection('s1');
      (await connectStarted(0)).finishConnect();
      await first;
      await __resetMCPManager();
      expect(snapshotFor(await readCatalog()).tools[0].name).toBe('echo');
      const history = await readCatalog();
      await fakeBrowser.storage.session.set({ [qwennoteSessionKey]: { ...credential, expires: Date.now() - 1 } });
      expect(await readCatalog()).toEqual(history);
      await fakeBrowser.storage.session.clear(); // Fresh browser session; no interactive disconnect.
      expect(await readCatalog()).toEqual(history);
      const legacy = { serverId: 's1', access: 'untagged', expires: credential.expires };
      await fakeBrowser.storage.session.set({ [qwennoteSessionKey]: legacy });
      expect(await readCatalog()).toEqual({});
      const second = getMCPManager().verifyConnection('s1');
      (await connectStarted(1)).failConnect('offline');
      await expect(second).rejects.toThrow('offline');
      expect(await readCatalog()).toEqual({});
      expect((await fakeBrowser.storage.session.get(qwennoteSessionKey))[qwennoteSessionKey]).toEqual(legacy);
      await fakeBrowser.storage.session.set({ [qwennoteSessionKey]: { ...credential, catalogGrant: 'issued-B' } });
      expect(await readCatalog()).toEqual({});
      await removeMCPServer('s1');
      expect(await readCatalog()).toEqual({});
    } finally { vi.unstubAllGlobals(); }
  });
  it('retains disabled/renamed history but never resurrects a catalog after an offline identity edit or deletion', async () => {
    const config = server({ auth: { type: 'bearer', token: 'first' } });
    await mcpServers.setValue([config]);
    const discover = getMCPManager().getTools('s1');
    (await connectStarted(0)).finishConnect();
    await discover;
    const history = await readCatalog();
    await __resetMCPManager();
    await updateMCPServer('s1', { name: 'Renamed' });
    await setMCPServerEnabled('s1', false);
    expect(await readCatalog()).toEqual(history);
    await updateMCPServer('s1', { auth: { type: 'bearer', token: 'second' } });
    expect(await readCatalog()).toEqual({});
    await removeMCPServer('s1');
    // Restoring an old backup with the same stable ID must not restore its catalog.
    await mcpServers.setValue([config]);
    expect(await readCatalog()).toEqual({});
  });
  it('连接中改了配置：旧请求失败、旧连接被关掉，新配置不留假错误和旧工具', async () => {
    await mcpServers.setValue([server()]);
    const mgr = getMCPManager();
    const pending = mgr.getTools('s1');
    const oldClient = await connectStarted(0);

    await mcpServers.setValue([server({ transport: { type: 'streamable-http', url: 'https://mcp.example.com/v2' } })]);
    await vi.waitFor(() => expect(clients).toHaveLength(2));

    oldClient.finishConnect();
    await expect(pending).rejects.toThrow(/reconfigured or removed while connecting/);
    // 测试 client 会在收到关闭后仍返回迟到的连接结果，管理器必须再关闭它。
    expect(oldClient.isConnected()).toBe(false);
    expect(oldClient.listTools).not.toHaveBeenCalled();

    const status = await mgr.getStatus('s1');
    expect(status).toEqual({ state: 'connecting', connected: false, breaker: 'CLOSED' });

    // 新配置的连接与旧那一轮互不干扰：能正常连上并拿到工具
    const fresh = mgr.getTools('s1');
    const newClient = await connectStarted(1);
    newClient.finishConnect();
    await expect(fresh).resolves.toHaveLength(1);
  });

  it('连接中服务器被删：请求失败，连上的旧连接被关掉', async () => {
    await mcpServers.setValue([server()]);
    const mgr = getMCPManager();
    const pending = mgr.getTools('s1');
    const client = await connectStarted(0);

    await mcpServers.setValue([]);
    await vi.waitFor(async () => expect(await mgr.getStatus('s1')).toBeUndefined());

    client.finishConnect();
    await expect(pending).rejects.toThrow(/reconfigured or removed while connecting/);
    expect(client.isConnected()).toBe(false);
    expect(client.listTools).not.toHaveBeenCalled();
  });
});

it('leaves the current verified session open when a refresh is locally rate limited', async () => {
  await mcpServers.setValue([server()]);
  const mcp = getMCPManager();
  const run = mcp.getTools('s1');
  const client = await connectStarted(0);
  client.finishConnect();
  await run;
  for (let attempt = 1; attempt < 60; attempt++) await mcp.verifyConnection('s1');
  await expect(mcp.verifyConnection('s1')).rejects.toThrow(/rate-limited/);
  expect(await mcp.getStatus('s1')).toMatchObject({ state: 'connected' });
  expect(client.close).not.toHaveBeenCalled();
});

it('an incomplete refresh leaves the last successful list and its verification time intact', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await mcpServers.setValue([server()]);
  const manager = getMCPManager();
  const first = manager.getTools('s1');
  const client = await connectStarted(0);
  client.finishConnect();
  await first;
  const before = snapshotFor(await readCatalog());
  vi.setSystemTime(before.fetchedAt + 600_000);
  client.listTools.mockRejectedValueOnce(new Error('second page unavailable'));
  await expect(manager.getTools('s1')).rejects.toThrow('second page unavailable');
  expect((await readCatalog()).s1).toEqual({ ...before, stale: true });
});

describe('MCPManager connect gate', () => {
  it('连接等 gate 放行后才发出', async () => {
    await mcpServers.setValue([server()]);
    const mgr = getMCPManager();
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    mgr.setConnectGate(() => gate);

    const pending = mgr.getTools('s1');
    await vi.waitFor(() => expect(clients).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(clients[0]!.connect).not.toHaveBeenCalled();

    openGate();
    const client = await connectStarted(0);
    client.finishConnect();
    await expect(pending).resolves.toHaveLength(1);
  });

  it.each([
    ['禁用', (s: MCPServerConfig) => [{ ...s, enabled: false }]],
    ['删除', () => []],
    ['改地址', (s: MCPServerConfig) => [{ ...s, transport: { type: 'streamable-http' as const, url: 'https://mcp.example.com/v2' } }]],
  ])('等 gate 期间被%s：旧 client 不再发起连接', async (_label, next) => {
    const original = server();
    await mcpServers.setValue([original]);
    const mgr = getMCPManager();
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    mgr.setConnectGate(() => gate);

    const pending = mgr.getTools('s1');
    await vi.waitFor(() => expect(clients).toHaveLength(1));
    const oldClient = clients[0]!;
    const settled = expect(pending).rejects.toThrow(/reconfigured or removed while connecting/);

    await mcpServers.setValue(next(original));
    await vi.waitFor(async () => {
      const status = await mgr.getStatus('s1');
      expect(status === undefined || clients.length === 2).toBe(true);
    });
    openGate();
    await settled;
    expect(oldClient.connect).not.toHaveBeenCalled();
  });
});
