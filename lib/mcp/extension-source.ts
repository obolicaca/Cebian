import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { typeboxSchemaValidator, type MCPToolResult } from './client';
import { isMcpExtensionId, type ExtensionMcpState } from './browser-sources';

import { getBrowserMcpConfig } from './browser-source-store';

const CONNECT_TIMEOUT = 3_000;

class ExtensionPort implements Transport {
  private port?: chrome.runtime.Port;
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;

  constructor(private readonly id: string) {}

  async start() {
    const port = chrome.runtime.connect(this.id, { name: 'lumo:mcp' });
    this.port = port;
    port.onMessage.addListener((message) => {
      const parsed = JSONRPCMessageSchema.safeParse(message);
      if (parsed.success) this.onmessage?.(parsed.data);
      else this.onerror?.(new Error('Invalid extension MCP message'));
    });
    port.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError?.message;
      if (this.port !== port) return;
      this.port = undefined;
      if (error) this.onerror?.(new Error(error));
      this.onclose?.();
    });
  }

  async send(message: JSONRPCMessage) {
    if (!this.port) throw new Error('Extension MCP connection closed');
    this.port.postMessage(message);
  }

  async close() {
    const port = this.port;
    if (!port) return;
    this.port = undefined;
    try { port.disconnect(); } catch {
      // 连接已经失效。
    }
    this.onclose?.();
  }
}

export async function withDeadline<T>(work: Promise<T>, timeout: number, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('MCP request timed out')), timeout);
      abort = () => reject(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    })]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

async function allowed(id: string) {
  return isMcpExtensionId(id) && id !== chrome.runtime.id && (await getBrowserMcpConfig()).extensions[id] === true;
}

async function probe(id: string, channel: 'lumo:probe' | 'lumo:authorize') {
  return await withDeadline(chrome.runtime.sendMessage(id, {
    channel, version: 1, id: crypto.randomUUID(),
    client: { id: chrome.runtime.id, name: 'Cebian', version: chrome.runtime.getManifest().version },
  }), channel === 'lumo:authorize' ? 20_000 : CONNECT_TIMEOUT);
}

async function usingClient<T>(id: string, run: (client: Client) => Promise<T>, signal?: AbortSignal, timeout = 8_000): Promise<T> {
  const client = new Client({ name: 'Cebian', version: chrome.runtime.getManifest().version }, { jsonSchemaValidator: typeboxSchemaValidator });
  const transport = new ExtensionPort(id);
  try {
    signal?.throwIfAborted();
    await withDeadline(client.connect(transport), CONNECT_TIMEOUT, signal);
    signal?.throwIfAborted();
    if (!await allowed(id)) throw new Error('Extension MCP source is disabled');
    signal?.throwIfAborted();
    return await withDeadline(run(client), timeout, signal);
  } finally {
    await transport.close();
  }
}

export async function inspectExtensionMcp(id: string, authorize = false): Promise<ExtensionMcpState> {
  if (!await allowed(id)) return { status: 'disabled' };
  let name: string | undefined;
  try {
    const response = await probe(id, authorize ? 'lumo:authorize' : 'lumo:probe');
    name = typeof response?.service?.name === 'string' ? response.service.name.slice(0, 120) : undefined;
    if (response?.ok !== true || !name ||
        typeof response.status?.enabled !== 'boolean' ||
        typeof response.status.authorized !== 'boolean' ||
        typeof response.status.ready !== 'boolean') return { name, status: 'unavailable' };
    if (!response.status.enabled || !response.status.authorized) return { name, status: 'approval' };
    if (!response.status.ready) return { name, status: 'unavailable' };
    const tools = await usingClient(id, async client => {
      const output = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 8 && output.length < 64; page++) {
        const next = await client.listTools(cursor ? { cursor } : undefined, { timeout: CONNECT_TIMEOUT });
        for (const { name, description, inputSchema, _meta } of next.tools) {
          const visibility = _meta?.ui as { visibility?: unknown[] } | undefined;
          if (Array.isArray(visibility?.visibility) && !visibility.visibility.includes('model')) continue;
          output.push({ name, description, inputSchema });
          if (output.length === 64) break;
        }
        cursor = next.nextCursor;
        if (!cursor || seen.has(cursor)) break;
        seen.add(cursor);
      }
      return output;
    });
    return { name, status: 'connected', tools };
  } catch (error) {
    return { name, status: 'error', error: String(error).slice(0, 300) };
  }
}

export async function callExtensionMcp(id: string, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<MCPToolResult> {
  if (!await allowed(id)) throw new Error('Extension MCP source is disabled');
  const response = await withDeadline(probe(id, 'lumo:probe'), CONNECT_TIMEOUT, signal);
  if (response?.ok !== true || response.status?.enabled !== true ||
      response.status.authorized !== true || response.status.ready !== true) {
    throw new Error('Extension MCP is unavailable or no longer authorized');
  }
  return usingClient(id, async client => {
    const result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: 30_000 });
    if (!Array.isArray(result.content)) throw new Error('Invalid MCP tool result');
    return { content: result.content, isError: result.isError === true };
  }, signal, 30_000);
}
