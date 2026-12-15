import type { AgentTool } from '@earendil-works/pi-agent-core';
import { TOOL_CHROME_API, TOOL_EXECUTE_JS, TOOL_INSPECT, TOOL_INTERACT, TOOL_PDF, TOOL_READ_PAGE, TOOL_SCREENSHOT, TOOL_TAB } from './names';

const tracked = new Set<string>([TOOL_EXECUTE_JS, TOOL_INSPECT, TOOL_INTERACT, TOOL_PDF, TOOL_READ_PAGE, TOOL_SCREENSHOT, TOOL_TAB, TOOL_CHROME_API]);

// 网页 MCP 的目标绑定在发现时创建的工具实例上，同名工具可以来自不同会话。
const boundTabs = new WeakMap<AgentTool<any>, number>();

function bindPageTarget(tool: AgentTool<any>, tabId: number) {
  boundTabs.set(tool, tabId);
}

function pageTarget(name: string, args: unknown, tools?: readonly AgentTool<any>[]): number | undefined {
  const tool = tools?.find(candidate => candidate.name === name);
  if (tool && boundTabs.has(tool)) return boundTabs.get(tool);
  if (!tracked.has(name) || !args || typeof args !== 'object') return;
  const params = args as Record<string, unknown>;
  if (name === TOOL_TAB && !['reload', 'switch', 'close', 'list_frames'].includes(String(params.action))) return;
  if (name === TOOL_CHROME_API) {
    if (params.namespace !== 'tabs' || !['update', 'reload', 'remove', 'duplicate'].includes(String(params.method))) return;
    return Array.isArray(params.args) && typeof params.args[0] === 'number' ? params.args[0] : undefined;
  }
  return typeof params.tabId === 'number' ? params.tabId : undefined;
}

export { bindPageTarget, pageTarget, tracked };
