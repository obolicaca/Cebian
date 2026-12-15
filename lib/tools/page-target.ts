import type { AgentTool } from '@earendil-works/pi-agent-core';
import { TOOL_CHROME_API, TOOL_EXECUTE_JS, TOOL_INSPECT, TOOL_INTERACT, TOOL_PDF, TOOL_READ_PAGE, TOOL_SCREENSHOT, TOOL_TAB } from './names';

const tracked = new Set<string>([TOOL_EXECUTE_JS, TOOL_INSPECT, TOOL_INTERACT, TOOL_PDF, TOOL_READ_PAGE, TOOL_SCREENSHOT, TOOL_TAB, TOOL_CHROME_API]);

// 网页 MCP 的目标绑定在发现时创建的工具实例上，同名工具可以来自不同会话。
const boundPages = new WeakMap<AgentTool<any>, { tabId: number; documentId?: string }>();
// 省略 tabId 时，审批和执行共用同一份已校验参数，切换焦点不改变目标。
const reloadTabs = new WeakMap<object, number>();

function bindReloadTarget(params: object, tabId: number) {
  reloadTabs.set(params, tabId);
}

function bindPageTarget(tool: AgentTool<any>, tabId: number, documentId?: string) {
  boundPages.set(tool, { tabId, documentId });
}

function boundPage(tool: AgentTool<any> | undefined) {
  return tool && boundPages.get(tool);
}

function pageTarget(name: string, args: unknown, tools?: readonly AgentTool<any>[]): number | undefined {
  const tool = tools?.find(candidate => candidate.name === name);
  const page = boundPage(tool);
  if (page) return page.tabId;
  if (!tracked.has(name) || !args || typeof args !== 'object') return;
  const params = args as Record<string, unknown>;
  if (name === TOOL_TAB && !['reload', 'switch', 'close', 'list_frames'].includes(String(params.action))) return;
  if (name === TOOL_CHROME_API) {
    if (params.namespace !== 'tabs' || !['update', 'reload', 'remove', 'duplicate'].includes(String(params.method))) return;
    if (Array.isArray(params.args) && typeof params.args[0] === 'number') return params.args[0];
    return params.method === 'reload' ? reloadTabs.get(params) : undefined;
  }
  return typeof params.tabId === 'number' ? params.tabId : undefined;
}

export { bindPageTarget, bindReloadTarget, boundPage, pageTarget, tracked };
