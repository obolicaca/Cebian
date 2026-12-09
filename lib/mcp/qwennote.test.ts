import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { connectQwennote } from './qwennote';
import { requestMcpConnection } from '../tools/request-mcp-connection';
import { qwennoteEndpoint, readQwennoteCredential } from './qwennote-constants';
import { mcpServers } from '../persistence/storage';
import { localMcpSession } from './catalog-storage';

const verify = vi.hoisted(() => vi.fn());
vi.mock('./manager', () => ({ getMCPManager: () => ({ verifyConnection: verify }) }));
const redirect = 'https://example.chromiumapp.org/qwennote';
const launch = vi.fn(async ({ url }: {url: string}) => {
  const params = new URL(url).searchParams;
  expect(params.get('scope')).toBe('qwennote:read');
  expect(params.get('code_challenge_method')).toBe('S256');
  return `${redirect}?code=test&state=${params.get('state')}`;
});
const fetcher = vi.fn(async (input: string) => Response.json(input.endsWith('/register')
  ? { client_id: 'public-client' } : { access_token: 'test-only', scope: 'qwennote:read' }));

describe('chat MCP setup', () => {
  beforeEach(() => {
    fakeBrowser.reset(); vi.clearAllMocks();
    vi.stubGlobal('chrome', { storage: fakeBrowser.storage, identity: { getRedirectURL: () => redirect, launchWebAuthFlow: launch } });
    vi.stubGlobal('fetch', fetcher);
    verify.mockResolvedValue([{name:'list_minutes'}]);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('returns only discovered tool names and retries discovery without another login', async () => {
    verify.mockRejectedValueOnce(new Error('offline'));
    expect((await connectQwennote()).status).toBe('authorized_discovery_failed');
    const result = await requestMcpConnection.execute('chat', {url:qwennoteEndpoint});
    expect(result.details).toEqual({status:'connected', tools:['list_minutes']});
    expect(launch).toHaveBeenCalledTimes(1);
    expect(await mcpServers.getValue()).toHaveLength(1);
  });
  it('rejects mismatched state before exchange or configuration', async () => {
    launch.mockResolvedValueOnce(`${redirect}?code=test&state=wrong`);
    await expect(connectQwennote()).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await mcpServers.getValue()).toHaveLength(0);
  });
  it('issues a distinct opaque catalog generation on every grant, even if the token is reused', async () => {
    const issued = async () => {
      await connectQwennote(true);
      const grant = (await readQwennoteCredential())?.catalogGrant;
      expect((await mcpServers.getValue())[0].catalogVersion).toBe(grant);
      return grant;
    };
    const first = await issued();
    expect(first).toMatch(/^oauth:[a-f0-9-]{36}$/);
    expect(await issued()).not.toBe(first);
  });
  it('does not contact arbitrary endpoints', async () => {
    await expect(requestMcpConnection.execute('chat',{url:'https://other.example/mcp'})).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('only signs out the reviewed grant locally and keeps its configuration', async () => {
    await connectQwennote(true);
    const [server] = await mcpServers.getValue();
    fetcher.mockClear(); launch.mockClear();
    expect(await localMcpSession(server.id, 'stale', true)).toBe(false);
    expect(await localMcpSession(server.id, server.catalogVersion!, false)).toBe(true);
    expect(await localMcpSession(server.id, server.catalogVersion!, true)).toBe(true);
    expect(await readQwennoteCredential()).toBeUndefined();
    expect(await mcpServers.getValue()).toMatchObject([{ id: server.id, enabled: false }]);
    expect(fetcher).not.toHaveBeenCalled(); expect(launch).not.toHaveBeenCalled();
  });

  it('an explicit connect recovers when a prior issuance stopped before writing its credential', async () => {
    await connectQwennote(true);
    const [config] = await mcpServers.getValue();
    await mcpServers.setValue([config], { id: config.id, grant: `oauth:${crypto.randomUUID()}` });
    await connectQwennote();
    expect(launch).toHaveBeenCalledTimes(2);
    expect((await readQwennoteCredential())?.catalogGrant).toBe((await mcpServers.getValue())[0].catalogVersion);
  });
});
