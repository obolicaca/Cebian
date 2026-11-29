import { webMcpOrigin, type WebMcpState, type PageTarget } from './browser-sources';
import { getBrowserMcpConfig } from './browser-source-store';
import { withDeadline } from './extension-source';
import type { MCPTool } from './client';

type WebTool = MCPTool & { token: string };
type Invocation = { token: string; args: Record<string, unknown> };

async function inWebMcpPage(origin: string, invocation?: Invocation): Promise<Omit<WebMcpState, 'tools'> & { tools?: WebTool[]; output?: string }> {
  if (location.origin !== origin) return { status: 'noPage' };
  const context = (document as Document & {
    modelContext?: {
      getTools?: () => Promise<Array<{ name: string; description?: string; inputSchema?: unknown; window?: Window; source?: Window }>>;
      executeTool?: (tool: unknown, args: Record<string, unknown> | string) => Promise<unknown>;
    };
  }).modelContext;
  if (!context?.getTools || !context.executeTool) return { status: 'unsupported' };

  const isolated = globalThis as typeof globalThis & {
    __cebianWebMcpTools?: Map<string, Awaited<ReturnType<NonNullable<typeof context.getTools>>>[number]>;
  };
  if (!isolated.__cebianWebMcpTools) {
    isolated.__cebianWebMcpTools = new Map();
    (context as unknown as EventTarget).addEventListener('toolchange', () => isolated.__cebianWebMcpTools?.clear());
  }
  const registrations = isolated.__cebianWebMcpTools;
  if (invocation) {
    const tool = registrations.get(invocation.token);
    if (!tool) return { status: 'error', error: 'WebMCP tool is no longer available' };
    try {
      const response = await context.executeTool(tool, invocation.args).catch(error => {
        // Chrome 155 之前的原生 API 在执行工具前要求 JSON 字符串。
        if (error instanceof DOMException && error.name === 'UnknownError' && error.message === 'Failed to parse input arguments') {
          return context.executeTool!(tool, JSON.stringify(invocation.args));
        }
        throw error;
      });
      const output = typeof response === 'string' ? response : JSON.stringify(response) ?? '';
      return { status: 'available', output: output.slice(0, 100_000) };
    } catch (error) {
      return { status: 'error', error: String(error).slice(0, 300) };
    }
  }
  const raw = (await context.getTools()).filter(tool => !(tool.source ?? tool.window) || (tool.source ?? tool.window) === window).slice(0, 64);
  const tools: WebTool[] = [];
  for (const tool of raw) {
    const { name, description, inputSchema } = tool;
    if (typeof name !== 'string' || !name || name.length > 200) continue;
    try {
      const schema = typeof inputSchema === 'string' ? JSON.parse(inputSchema) : inputSchema;
      if (schema != null && (typeof schema !== 'object' || schema.type !== 'object' ||
          (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((key: unknown) => typeof key !== 'string'))) ||
          (schema.properties !== undefined && (!schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties))))) continue;
      const token = crypto.randomUUID();
      if (registrations.size >= 256) registrations.delete(registrations.keys().next().value!);
      registrations.set(token, tool);
      tools.push({ name, description, token, inputSchema: schema ?? { type: 'object', properties: {} } });
    } catch {
      // 跳过网页提供的无效参数定义。
    }
  }
  return { status: 'available', tools };
}

async function activeWebMcpTab(windowId?: number): Promise<number | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, ...(windowId === undefined ? { lastFocusedWindow: true } : { windowId }) });
  return tab?.id;
}

async function pageTarget(tabId: number): Promise<PageTarget | undefined> {
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  const origin = webMcpOrigin(frame?.url);
  if (frame?.documentId && origin) return { tabId, origin, documentId: frame.documentId };
}

async function executePage(target: PageTarget, invocation?: Invocation, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const [result] = await withDeadline(chrome.scripting.executeScript({
    target: { tabId: target.tabId, documentIds: [target.documentId] },
    func: inWebMcpPage,
    args: [target.origin, ...(invocation ? [invocation] : [])] as [string, Invocation?],
  }), invocation ? 30_000 : 3_000, signal);
  if (!result?.result) throw new Error('WebMCP page did not respond');
  return result.result;
}

export async function captureWebMcpPage(windowId?: number): Promise<PageTarget | undefined> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, ...(windowId === undefined ? { lastFocusedWindow: true } : { windowId }) });
    if (tab?.id === undefined || !webMcpOrigin(tab.url)) return;
    const target = await pageTarget(tab.id);
    if (target) return { ...target, windowId: tab.windowId };
  } catch {
    // 未取得网页身份时，仍可正常聊天。
  }
}

export async function inspectWebMcp(tabId: number | undefined, captured?: PageTarget): Promise<Omit<WebMcpState, 'tools'> & { tools?: WebTool[]; target?: PageTarget }> {
  if (tabId === undefined) return { status: 'noPage' };
  try {
    const target = captured ?? await pageTarget(tabId);
    if (!target) return { status: 'noPage' };
    const { origin } = target;
    const config = (await getBrowserMcpConfig()).web;
    if (!config.enabled) return { origin, status: 'disabled' };
    if (!config.origins.includes(origin)) return { origin, status: 'approval' };
    return { ...await executePage(target), target, origin };
  } catch (error) {
    return { status: 'error', error: String(error).slice(0, 300) };
  }
}

export async function callWebMcp(target: PageTarget, token: string, args: Record<string, unknown>, signal?: AbortSignal) {
  const current = await pageTarget(target.tabId);
  const active = await activeWebMcpTab(target.windowId);
  const config = (await getBrowserMcpConfig()).web;
  if (!config.enabled || !config.origins.includes(target.origin) || current?.origin !== target.origin ||
      current.documentId !== target.documentId || active !== target.tabId) {
    throw new Error('WebMCP page changed or is no longer authorized');
  }
  const result = await executePage(target, { token, args }, signal);
  if (result.status !== 'available' || result.output === undefined) {
    throw new Error(result.error ?? 'WebMCP tool is no longer available');
  }
  return result.output;
}
