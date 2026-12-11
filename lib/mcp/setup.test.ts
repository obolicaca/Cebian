import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { addMCPServer, setMCPServerEnabled, updateMCPServer } from '@/lib/mcp/store';
import { mcpServers } from '@/lib/persistence/storage';
import { verificationVersion } from '@/lib/mcp/catalog-storage';
import { __resetMCPManager, getMCPManager } from '@/lib/mcp/manager';
import { cancelMcpDraft, createMcpDraft, getMcpDraft, reviseMcpDraft, saveMcpDraft } from '@/lib/mcp/setup';

beforeEach(() => fakeBrowser.reset());
afterEach(() => vi.useRealTimers());

it('previews only the declared configuration and masks credentials across the draft API', async () => {
  const source = { text: [
    'Documentation: https://docs.fixture.test/guide',
    '',
    '```json',
    JSON.stringify({
      name: 'Acme',
      url: 'https://mcp.fixture.test/mcp?signature=hidden-query',
      headers: { Authorization: 'Bearer hidden-token', 'X-Key': 'hidden-header' },
    }),
    '```',
  ].join('\n') };
  const draft = await createMcpDraft(source, 'chat-1');
  expect(draft.rows).toMatchObject([{
    name: 'Acme',
    url: 'https://mcp.fixture.test/mcp?…',
    headerNames: ['Authorization', 'X-Key'],
    transport: 'streamable-http',
    inferredTransport: true,
    auth: 'bearer',
    state: 'ready',
    credentialsReady: true,
  }]);
  expect(JSON.stringify(await getMcpDraft(draft.draftId, 'chat-1'))).not.toMatch(/hidden-|docs.fixture/);
  expect(await mcpServers.getValue()).toEqual([]);
});

it('requires a row choice for a batch and commits each selected valid row independently', async () => {
  const draft = await createMcpDraft({ text: JSON.stringify({
    mcpServers: {
      Alpha: { type: 'http', url: 'https://alpha.test/mcp' },
      Bad: { command: 'untrusted-command', args: ['--token', 'private-argument'] },
      Beta: { type: 'sse', url: 'https://beta.test/sse' },
    },
  }) });
  await expect(saveMcpDraft(draft.draftId)).rejects.toThrow('selection_required');
  const selected = draft.rows.map(({ key }) => ({ key }));
  const result = await saveMcpDraft(draft.draftId, selected);
  expect(result.rows.map(row => row.status)).toEqual(['added', 'blocked', 'added']);
  expect((await mcpServers.getValue()).map(({ name, enabled }) => ({ name, enabled })))
    .toEqual([{ name: 'Alpha', enabled: true }, { name: 'Beta', enabled: true }]);
  expect(JSON.stringify(result)).not.toContain('private-argument');
  expect(await saveMcpDraft(draft.draftId, selected)).toEqual(result);
});

it('scopes draft reads and writes to the owner and replaces rather than saves a credential amendment', async () => {
  const old = await createMcpDraft({ text: 'Name: Authenticated\nURL: https://mcp.fixture.test/mcp\nAuthorization: Bearer <YOUR_TOKEN>\nX-Scope: acme-private' }, 'chat-1');
  expect(old.rows[0]).toMatchObject({ state: 'incomplete', auth: 'bearer', credentialsReady: false });
  await expect(getMcpDraft(old.draftId)).rejects.toThrow('draft_unavailable');
  await expect(saveMcpDraft(old.draftId, undefined, 'chat-2')).rejects.toThrow('draft_unavailable');
  await expect(cancelMcpDraft(old.draftId, 'chat-2')).rejects.toThrow('draft_unavailable');
  const patched = await reviseMcpDraft(old.draftId, old.rows[0].key, { bearerToken: 'private-bearer' }, 'chat-1');
  expect(patched.draftId).not.toBe(old.draftId);
  expect(patched.rows[0]).toMatchObject({ state: 'ready', auth: 'bearer', credentialsReady: true });
  expect(JSON.stringify(patched)).not.toMatch(/private-bearer|acme-private/);
  await expect(saveMcpDraft(old.draftId, undefined, 'chat-1')).rejects.toThrow('draft_unavailable');
  expect(await mcpServers.getValue()).toEqual([]);
  await saveMcpDraft(patched.draftId, undefined, 'chat-1');
  expect(await mcpServers.getValue()).toMatchObject([{
    auth: { type: 'bearer', token: 'private-bearer' }, transport: { headers: { 'X-Scope': 'acme-private' } },
  }]);
});

it('refuses an update whose reviewed target has changed while the preview was open', async () => {
  const existing = await addMCPServer({
    name: 'Acme', enabled: false, transport: { type: 'streamable-http', url: 'https://mcp.fixture.test/mcp' },
    auth: { type: 'bearer', token: 'old-private-value' },
  });
  const draft = await createMcpDraft({ text: JSON.stringify({
    name: 'ACME', url: 'https://mcp.fixture.test/mcp', token: 'preview-private-value',
  }) });
  expect(draft.rows[0]).toMatchObject({ state: 'conflict', update: { changes: ['name', 'credentials'] } });
  await updateMCPServer(existing.id, { auth: { type: 'bearer', token: 'later-private-value' } });
  expect((await saveMcpDraft(draft.draftId, [{ key: draft.rows[0].key, action: 'update' }])).rows)
    .toEqual([{ key: draft.rows[0].key, status: 'stale' }]);
  expect(await mcpServers.getValue()).toMatchObject([{
    id: existing.id, enabled: false, auth: { type: 'bearer', token: 'later-private-value' },
  }]);
});

it('recognizes Markdown key-value fields without treating partially masked tokens as real credentials', async () => {
  const draft = await createMcpDraft({ text: [
    '- **名称:** Example',
    '- **MCP URL:** \x60https://fixture.invalid/mcp\x60',
    '- **传输协议:** Streamable HTTP',
    '- **Authorization:** Bearer abc123***',
  ].join('\n') });
  expect(draft.rows[0]).toMatchObject({
    name: 'Example', url: 'https://fixture.invalid/mcp', state: 'incomplete', auth: 'bearer', credentialsReady: false,
  });
  expect(JSON.stringify(draft)).not.toContain('abc123');
});

it('rejects conflicting JSON fields without discarding unrelated valid servers', async () => {
  const draft = await createMcpDraft({ text: '{"mcpServers":{"Ambiguous":{"url":"https://a.invalid/mcp","u\\u0072l":"https://b.invalid/mcp"},"Valid":{"url":"https://c.invalid/mcp"}}}' });
  expect(draft.rows.map(({ state }) => state)).toEqual(['incomplete', 'ready']);
  const result = await saveMcpDraft(draft.draftId, draft.rows.map(({ key }) => ({ key })));
  expect(result.rows.map(({ status }) => status)).toEqual(['blocked', 'added']);
  expect(await mcpServers.getValue()).toMatchObject([{ name: 'Valid', transport: { url: 'https://c.invalid/mcp' } }]);
});

it('cleans canceled and expired drafts without touching server storage', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  const source = { text: '{"url":"https://mcp.fixture.test/mcp","token":"cancel-secret"}' };
  const canceled = await createMcpDraft(source, 'original-chat');
  expect(await cancelMcpDraft(canceled.draftId, 'original-chat')).toBe(true);
  await expect(saveMcpDraft(canceled.draftId, undefined, 'original-chat')).rejects.toThrow('draft_unavailable');
  const expired = await createMcpDraft(source, 'original-chat');
  expect(expired.expiresAt - Date.now()).toBe(15 * 60_000);
  vi.setSystemTime(expired.expiresAt);
  await expect(saveMcpDraft(expired.draftId, undefined, 'original-chat')).rejects.toThrow('draft_unavailable');
  expect(await mcpServers.getValue()).toEqual([]);
});

it('serializes direct and draft writes, dedupes canonical endpoints, and preserves trailing slash differences', async () => {
  const input = { name: 'Service', transport: { type: 'streamable-http' as const, url: 'HTTPS://FIXTURE.test:443/mcp?x=1&y=2' } };
  const source = { input };
  const drafts = await Promise.all([createMcpDraft(source), createMcpDraft(source)]);
  const [, ...saved] = await Promise.all([
    addMCPServer({ ...input, name: 'Other account' }),
    ...drafts.map(draft => saveMcpDraft(draft.draftId)),
  ]);
  expect(saved.map(result => result.rows[0].status).sort()).toEqual(['added', 'reused']);
  expect(saved[0].rows[0].serverId).toBe(saved[1].rows[0].serverId);
  const preview = await createMcpDraft({ input: { ...input, transport: { ...input.transport, url: 'https://fixture.test/mcp/?x=1&y=2' } } });
  expect(preview.rows[0]).toMatchObject({ state: 'conflict' });
  expect((await saveMcpDraft(preview.draftId, [{ key: preview.rows[0].key, action: 'add', name: 'Another path' }])).rows[0].status).toBe('added');
  expect((await mcpServers.getValue()).map(server => server.name).sort()).toEqual(['Another path', 'Other account', 'Service']);
});

it('shows only the fields of a reviewed update and never carries implicit credentials to a new target', async () => {
  const server = await addMCPServer({
    enabled: false, name: 'Acme', transport: { type: 'sse', url: 'https://a.fixture.test/sse', headers: { 'X-Auth': 'private-header' } },
    auth: { type: 'bearer', token: 'private-token' },
  });
  const changedTarget = await createMcpDraft({ text: '{"name":"Acme","url":"https://b.fixture.test/sse","type":"sse"}' });
  expect(changedTarget.rows[0].update).toMatchObject({ issues: ['target_changed'] });
  expect((await saveMcpDraft(changedTarget.draftId, [{ key: changedTarget.rows[0].key, action: 'update' }])).rows[0].status).toBe('blocked');
  const rotated = await createMcpDraft({ text: '{"name":"Acme","url":"https://a.fixture.test/sse","type":"sse","token":"new-private-token"}' });
  expect(rotated.rows[0].update).toMatchObject({ changes: ['credentials'], auth: 'bearer', headerNames: ['Authorization', 'X-Auth'] });
  expect(JSON.stringify(rotated)).not.toMatch(/private-(token|header)/);
  expect((await saveMcpDraft(rotated.draftId, [{ key: rotated.rows[0].key, action: 'update' }])).rows[0])
    .toMatchObject({ status: 'updated', serverId: server.id, enabled: false });
  expect(await mcpServers.getValue()).toMatchObject([{
    name: 'Acme', enabled: false, transport: { headers: { 'X-Auth': 'private-header' } }, auth: { token: 'new-private-token' },
  }]);
});

it('limits HTTP automation to anonymous loopback while preserving direct settings HTTP', async () => {
  const source = { input: {
    name: 'Local network', transport: { type: 'streamable-http' as const, url: 'http://fixture.invalid/mcp' },
    auth: { type: 'bearer' as const, token: 'private-manual-token' },
  } };
  const settings = await createMcpDraft(source);
  expect(settings.rows[0].state).toBe('ready');
  const chat = await createMcpDraft(source, 'chat-1');
  expect(chat.rows[0]).toMatchObject({ state: 'unsupported', issues: ['unsafe_http'] });
  const loopback = await createMcpDraft({ text: '{"url":"http://127.0.0.1:9123/mcp","type":"http"}' }, 'chat-1');
  expect(loopback.rows[0].state).toBe('ready');
  const unsafe = await createMcpDraft({ text: '{"url":"http://127.0.0.1.fixture.invalid/mcp","type":"http"}' }, 'chat-1');
  expect(unsafe.rows[0].state).toBe('unsupported');
});

it.each([
  ['two-column Markdown table', [
    '| 配置项 | 配置值 |',
    '| :--- | ---: |',
    '| URL | \x60https://fixture.invalid/mcp?key=hidden-query\x60 |',
    '| **名称** | 客户服务 |',
    '| 传输协议 | Streamable HTTP |',
    '| 认证方式 | Bearer Token |',
    '| Token | fixture-table-token |',
  ].join('\n'), 'fixture-table-token'],
  ['tab-separated DOM rows', [
    'URL\thttps://fixture.invalid/mcp?key=hidden-query',
    '名称\t客户服务',
    '传输协议\tStreamable HTTP',
    '认证方式\tBearer Token',
    'Token\tfixture-dom-token',
  ].join('\n'), 'fixture-dom-token'],
])('previews and confirms only the declared configuration from %s', async (_format, text, token) => {
  const draft = await createMcpDraft({ text }, 'chat-customer');
  expect(draft.rows).toMatchObject([{
    name: '客户服务',
    url: 'https://fixture.invalid/mcp?…',
    transport: 'streamable-http',
    inferredTransport: false,
    auth: 'bearer',
    state: 'ready',
  }]);
  expect(JSON.stringify(draft)).not.toMatch(/hidden-query|fixture-(table|dom)-token/);
  expect(await mcpServers.getValue()).toEqual([]);
  expect((await saveMcpDraft(draft.draftId, undefined, 'chat-customer')).rows[0].status).toBe('added');
  expect(await mcpServers.getValue()).toMatchObject([{ auth: { type: 'bearer', token } }]);
});

it.each([false, true])('persistently saves a missing bearer and applies the user connection choice on completion (switched off: %s)', async (off) => {
  const draft = await createMcpDraft({ text: '{"name":"Team","url":"https://fixture.invalid/mcp","auth":"bearer"}' });
  expect(draft.rows[0]).toMatchObject({ state: 'incomplete', canSaveIncomplete: true, issues: ['missing_credentials'] });
  expect(await mcpServers.getValue()).toEqual([]);
  const selections = [{ key: draft.rows[0].key, action: 'save_incomplete' as const }];
  const receipt = await saveMcpDraft(draft.draftId, selections);
  expect(receipt.rows[0]).toMatchObject({ status: 'saved_incomplete', enabled: false });
  expect(await saveMcpDraft(draft.draftId, selections)).toEqual(receipt);

  await chrome.storage.session.clear();
  const retained = (await mcpServers.getValue())[0];
  expect(retained).toMatchObject({
    id: receipt.rows[0].serverId, enabled: false, auth: { type: 'bearer', token: '' }, pendingSetup: { enableOnCompletion: true },
  });
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'));
  try {
    expect(await getMCPManager().getEnabledServers()).toEqual([]);
    expect(await setMCPServerEnabled(retained.id, true)).toMatchObject({ enabled: false });
    expect(await getMCPManager().getAllTools()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await __resetMCPManager();
    fetch.mockRestore();
  }

  if (off) await setMCPServerEnabled(retained.id, false);
  const latest = (await mcpServers.getValue())[0];
  const preview = await createMcpDraft({
    input: { name: latest.name, transport: latest.transport, auth: { type: 'bearer', token: 'replacement-token' } },
    serverId: latest.id,
    version: verificationVersion(latest),
  });
  expect((await saveMcpDraft(preview.draftId)).rows[0]).toMatchObject({
    status: 'updated', serverId: retained.id, enabled: !off,
  });
  expect((await mcpServers.getValue())[0].pendingSetup).toBeUndefined();
});

it('requires explicit deferral and rejects deferral when other fields or headers need repair', async () => {
  const missingBearer = await createMcpDraft({ text: '{"url":"https://fixture.invalid/mcp","auth":"bearer"}' });
  expect((await saveMcpDraft(missingBearer.draftId)).rows[0].status).toBe('blocked');
  for (const text of [
    '{"name":"No URL","type":"sse","auth":"bearer"}',
    '{"url":"https://fixture.invalid/mcp","auth":"bearer","headers":{"X-Key":"${MISSING}"}}',
    '{"url":"https://fixture.invalid/mcp","auth":"bearer","token":"already-complete"}',
    '{"url":"http://127.0.0.1:4213/mcp","type":"sse","auth":"bearer"}',
  ]) {
    const draft = await createMcpDraft({ text }, 'chat-missing');
    expect(draft.rows[0].canSaveIncomplete).toBeFalsy();
    expect((await saveMcpDraft(draft.draftId, [{ key: draft.rows[0].key, action: 'save_incomplete' }], 'chat-missing')).rows[0].status)
      .toBe('blocked');
  }
  expect(await mcpServers.getValue()).toEqual([]);
});

it('previews and preserves explicit disabled state for a new imported JSON server', async () => {
  const draft = await createMcpDraft({ text: '{"mcpServers":{"Import":{"url":"https://fixture.invalid/mcp","enabled":false,"token":"disabled-private-token"}}}' });
  expect(draft.rows[0]).toMatchObject({ enabled: false, state: 'ready', auth: 'bearer' });
  expect(JSON.stringify(draft)).not.toContain('disabled-private-token');
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'));
  try {
    const result = await saveMcpDraft(draft.draftId);
    expect(result.rows[0]).toMatchObject({ status: 'added', enabled: false });
    expect(await mcpServers.getValue()).toMatchObject([{ id: result.rows[0].serverId, enabled: false }]);
    expect(await getMCPManager().getAllTools()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await __resetMCPManager();
    fetch.mockRestore();
  }
});

it('retains empty legacy headers and the connection generation on a manual name-only edit', async () => {
  const existing = await addMCPServer({
    name: 'Original',
    transport: { url: 'https://fixture.invalid/mcp', type: 'streamable-http', headers: { 'X-Empty': '', 'X-Scope': 'private-scope' } },
  });
  const draft = await createMcpDraft({
    serverId: existing.id,
    version: verificationVersion(existing),
    input: {
      name: 'Renamed',
      transport: { ...existing.transport, headers: { 'x-empty': '', 'x-scope': 'private-scope' } },
      auth: { type: 'none' },
    },
  });
  expect(draft.rows[0]).toMatchObject({ state: 'ready', credentialsReady: true, update: { changes: ['name'] } });
  expect(JSON.stringify(draft)).not.toContain('private-scope');
  expect((await saveMcpDraft(draft.draftId)).rows[0]).toMatchObject({ status: 'updated', serverId: existing.id });
  expect(await mcpServers.getValue()).toMatchObject([{
    id: existing.id, name: 'Renamed', transport: { headers: { 'X-Empty': '', 'X-Scope': 'private-scope' } },
    catalogVersion: existing.catalogVersion,
  }]);
});

it('fills only missing headers and bearer in a new preview and never echoes entered values', async () => {
  const draft = await createMcpDraft({ text: '{"url":"https://fixture.invalid/mcp","auth":"bearer","headers":{"X-Key":"***","X-Existing":"known-private-header"}}' }, 'revise-chat');
  const { key } = draft.rows[0];
  expect(draft.rows[0]).toMatchObject({ state: 'incomplete', missingHeaderNames: ['X-Key'] });
  await expect(reviseMcpDraft(draft.draftId, key, { headers: { 'X-Existing': 'different-private-header' } }, 'revise-chat'))
    .rejects.toThrow('invalid_source');
  await expect(reviseMcpDraft(draft.draftId, key, { url: 'https://other.invalid/mcp' }, 'revise-chat'))
    .rejects.toThrow('invalid_source');
  const revised = await reviseMcpDraft(draft.draftId, key, {
    bearerToken: 'filled-private-token', headers: { 'x-key': 'filled-private-header' },
  }, 'revise-chat');
  expect(revised.rows[0]).toMatchObject({ state: 'ready', credentialsReady: true, headerNames: ['Authorization', 'X-Key', 'X-Existing'] });
  expect(revised.rows[0].missingHeaderNames ?? []).toEqual([]);
  expect(JSON.stringify(revised)).not.toMatch(/(?:known|filled)-private-/);
  expect(await mcpServers.getValue()).toEqual([]);
  await expect(saveMcpDraft(draft.draftId, undefined, 'revise-chat')).rejects.toThrow('draft_unavailable');
  await saveMcpDraft(revised.draftId, undefined, 'revise-chat');
  expect(await mcpServers.getValue()).toMatchObject([{
    auth: { type: 'bearer', token: 'filled-private-token' },
    transport: { headers: { 'X-Key': 'filled-private-header', 'X-Existing': 'known-private-header' } },
  }]);
});

it('requires a new preview when correcting a missing endpoint or protocol', async () => {
  const draft = await createMcpDraft({ text: '{"name":"Remote","auth":"bearer"}' }, 'endpoint-chat');
  expect(draft.rows[0].issues).toEqual(expect.arrayContaining(['missing_url', 'missing_transport']));
  const revised = await reviseMcpDraft(draft.draftId, draft.rows[0].key, {
    url: 'https://corrected.invalid/remote?signature=private-signature', transport: 'sse', bearerToken: 'corrected-private-token',
  }, 'endpoint-chat');
  expect(revised.rows[0]).toMatchObject({ state: 'ready', url: 'https://corrected.invalid/remote?…', transport: 'sse' });
  expect(JSON.stringify(revised)).not.toMatch(/private-signature|corrected-private-token/);
  expect(await mcpServers.getValue()).toEqual([]);
  const mixed = await createMcpDraft({ text: '{"url":"https://a.invalid/mcp","endpoint":"https://b.invalid/mcp","auth":"bearer"}' }, 'endpoint-chat');
  await expect(reviseMcpDraft(mixed.draftId, mixed.rows[0].key, { url: 'https://a.invalid/mcp' }, 'endpoint-chat'))
    .rejects.toThrow('invalid_source');
});
