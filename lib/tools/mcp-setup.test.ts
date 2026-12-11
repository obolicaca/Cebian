import { beforeEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { wrapUserRequest } from '@/lib/agent/prompt-envelope';
import { mcpServers } from '@/lib/persistence/storage';
import { createSessionMcpSetup } from './mcp-setup';

vi.mock('@/lib/mcp/manager', () => ({ getMCPManager: () => ({ getTools: async () => [{ name: 'search' }] }) }));
beforeEach(() => fakeBrowser.reset());

it('keeps credentials out of chat preview and writes only after the user saves it', async () => {
  const setup = createSessionMcpSetup('chat-a');
  const request = 'Preview the MCP configuration I provided.';
  const text = JSON.stringify({ name: 'Protected', url: 'https://mcp.fixture.test/mcp', token: 'fixture-private-token' });
  setup.prepare({ kind: 'text', text }, request);
  const messages = [{ role: 'user' as const, content: wrapUserRequest(request), timestamp: 1 }];
  expect(await setup.gate.classify?.({}, 'test-call', messages)).toMatchObject({ kind: 'ordinary' });

  const pending = new Promise<NonNullable<ReturnType<typeof setup.bridge.getPending>>>(resolve => {
    setup.bridge.subscribe(value => { if (value) resolve(value); });
  });
  const task = setup.tool.execute('test-call', {});
  const preview = (await pending).request;
  expect(JSON.stringify(preview)).not.toContain('fixture-private-token');
  expect(await mcpServers.getValue()).toEqual([]);
  setup.bridge.resolve({ kind: 'save', requestId: preview.requestId, selections: [{ key: preview.draft!.rows[0].key }] });
  const result = await task;
  expect(JSON.stringify(result)).not.toContain('fixture-private-token');
  expect(result.details.rows).toMatchObject([{ name: 'Protected', verification: 'connected', discovered: 1 }]);
  expect(await mcpServers.getValue()).toMatchObject([{ name: 'Protected', enabled: true }]);
});

it('denies an MCP setup tool call that lacks a matching user request', async () => {
  const setup = createSessionMcpSetup('chat-b');
  const messages = [{ role: 'user' as const, content: wrapUserRequest('Summarize the page'), timestamp: 1 }];
  expect(await setup.gate.classify?.({}, 'test-call', messages)).toMatchObject({ kind: 'blocked' });
  await expect(setup.tool.execute('test-call', {})).rejects.toThrow();
  expect(await mcpServers.getValue()).toEqual([]);
});
