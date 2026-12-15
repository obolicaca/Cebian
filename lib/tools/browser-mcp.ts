import { trackPageTool } from './track-page-tool';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { getBrowserMcpConfig, browserMcpConfigVersion } from '@/lib/mcp/browser-source-store';
import { callExtensionMcp, inspectExtensionMcp } from '@/lib/mcp/extension-source';
import { callWebMcp, inspectWebMcp } from '@/lib/mcp/web-source';
import type { PageTarget } from '@/lib/mcp/browser-sources';
import type { MCPTool } from '@/lib/mcp/client';
import { convertContent } from './mcp-tool';

const prefix = 'browser_mcp__';

async function makeTool(
  identity: string,
  source: string,
  tool: MCPTool,
  run: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<Awaited<ReturnType<typeof callExtensionMcp>>>,
): Promise<AgentTool<MCPTool['inputSchema']>> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([identity, tool.name])));
  const hash = Array.from(new Uint8Array(bytes).slice(0, 8), byte => byte.toString(16).padStart(2, '0')).join('');
  const slug = tool.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32);
  const label = `${source} / ${tool.name}`;
  return {
    name: `${prefix}${slug}_${hash}`,
    label,
    description: `[${source}] ${tool.name}: ${tool.description ?? ''}`,
    parameters: tool.inputSchema,
    async execute(_id, args, signal) {
      signal?.throwIfAborted();
      const response = await run((args ?? {}) as Record<string, unknown>, signal);
      const content = convertContent(response.content);
      if (response.isError) throw new Error(content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n'));
      return { content, details: { source, tool: tool.name } };
    },
  };
}

async function discoverExtensionTools() {
  const ids = Object.entries((await getBrowserMcpConfig()).extensions).filter(([, enabled]) => enabled).map(([id]) => id);
  return (await Promise.all(ids.map(async id => {
    const state = await inspectExtensionMcp(id);
    return await Promise.all((state.tools ?? []).map(tool =>
      makeTool(id, state.name ?? id, tool, (args, signal) => callExtensionMcp(id, tool.name, args, signal)),
    ));
  }))).flat();
}

async function discoverWebTools(page?: PageTarget, sessionId?: string) {
  if (!page) return [];
  const { tools, target } = await inspectWebMcp(page.tabId, page);
  if (!target || !tools) return [];
  const source = new URL(target.origin).hostname;
  const discovered = await Promise.all(tools.map(tool => makeTool(target.documentId, source, tool, async (args, signal) => ({
    content: [{ type: 'text', text: await callWebMcp(target, tool.token, args, signal) }],
  }))));
  return sessionId ? discovered.map(tool => trackPageTool(sessionId, tool, target.tabId, target.documentId)) : discovered;
}

export async function discoverBrowserMcpTools(page?: PageTarget, sessionId?: string): Promise<AgentTool[]> {
  const version = browserMcpConfigVersion();
  const results = await Promise.allSettled([discoverExtensionTools(), discoverWebTools(page, sessionId)]);
  if (version !== browserMcpConfigVersion()) return [];
  const tools = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  return [...new Map(tools.map(tool => [tool.name, tool])).values()];
}

export function existingBrowserMcpTools(tools: AgentTool[]): AgentTool[] {
  return tools.filter(tool => tool.name.startsWith(prefix));
}

export function replaceBrowserMcpTools(current: AgentTool[], fresh: AgentTool[]): AgentTool[] {
  return [...current.filter(tool => !tool.name.startsWith(prefix)), ...fresh];
}
