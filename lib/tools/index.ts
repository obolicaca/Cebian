import { trackPageTool } from './track-page-tool';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { createSessionAskUserTool } from './ask-user';
import { createDraftTaskTool } from './draft-task';
import { requestMcpConnection } from './request-mcp-connection';
import { executeJsTool } from './execute-js';
import { readPageTool } from './read-page';
import { interactTool } from './interact';
import { inspectTool } from './inspect';
import { tabTool } from './tab';
import { screenshotTool } from './screenshot';
import { pdfTool } from './pdf';
import { fsCreateFileTool } from './fs-create-file';
import { createOfficeFileTool } from './fs-create-office';
import { fsEditFileTool } from './fs-edit-file';
import { fsMkdirTool } from './fs-mkdir';
import { fsRenameTool } from './fs-rename';
import { fsDeleteTool } from './fs-delete';
import { createFsReadFileTool } from './fs-read-file';
import { fsListTool } from './fs-list';
import { fsSearchTool } from './fs-search';
import { fsSaveUrlTool } from './fs-save-url';
import { createPackageBrowserTabsTool } from './package-browser-tabs';
import { chromeApiTool } from './chrome-api-tool';
import { createWebSearchTool } from './web-search';
import { SessionToolContext } from './session-context';
import { TOOL_ASK_USER, TOOL_MCP_SETUP } from '@/lib/tools/names';
import { getMCPManager } from '@/lib/mcp/manager';
import { createMCPAgentTool } from './mcp-tool';
import {
  resolveSearchEnginesConfig,
  resolveVirtualShellSettings,
  searchEnginesConfig,
  virtualShellSettings,
} from '@/lib/persistence/storage';
import { activeTaskRunForSession } from '@/lib/persistence/task-db';
import { enabledSearchEngines } from '@/lib/search/engines';

/** Non-interactive tools shared by all sessions. `runSkillTool` is intentionally
 *  NOT here —— 每个 session 用 `createSessionRunSkill(sessionId)` 拿到
 *  绑定到该 session workspace 的实例，避免 vfs 写入丢失会话上下文。 */
const sharedTools: AgentTool<any>[] = [
  executeJsTool, readPageTool, interactTool, inspectTool, tabTool, screenshotTool, pdfTool,
  fsCreateFileTool, fsEditFileTool, fsMkdirTool, fsRenameTool, fsDeleteTool,
  fsListTool, fsSearchTool, fsSaveUrlTool,
  chromeApiTool,
];

/**
 * Discover MCP tools across all enabled servers, isolating per-server failures.
 * Returns AgentTool instances ready to merge into a session's tool array.
 *
 * Safe to call repeatedly — manager caches results with a long TTL and dedups
 * concurrent refreshes.
 *
 * Filters out tools whose `_meta.ui.visibility` excludes `"model"` per MCP
 * Apps SEP-1865 — those are app-only tools (callable by the iframe via
 * `tools/call` but invisible to the LLM). v1 doesn't proxy app-initiated
 * tool calls, so app-only tools are effectively dormant; we still exclude
 * them from the agent's list to honour the spec and avoid polluting the
 * LLM with unreachable options.
 */
export async function discoverMCPTools(): Promise<AgentTool<any>[]> {
  const mcpResults = await getMCPManager().getAllTools();
  const out: AgentTool<any>[] = [];
  for (const result of mcpResults) {
    if (result.error) {
      console.warn('[mcp] Tool discovery could not complete');
      continue;
    }
    for (const t of result.tools) {
      const visibility = t._meta?.ui?.visibility;
      if (Array.isArray(visibility) && !visibility.includes('model')) {
        // Spec MUST: do not expose app-only tools to the agent. Warn once
        // per discovery so a user wondering where their tool went finds
        // an answer in the BG console rather than digging through specs.
        console.warn(`[mcp] hidden from agent: "${t.name}" on "${result.server.name}" — _meta.ui.visibility=${JSON.stringify(visibility)}`);
        continue;
      }
      out.push(createMCPAgentTool(result.server, t));
    }
  }
  return out;
}

/**
 * Build the full tool array for a session = interactive tools + shared + the
 * per-session `run_skill` instance (sessionId-bound so its vfs writes land in
 * the session's workspace) + `web_search`（按当前引擎配置构造，描述里列出启用的
 * 引擎）+ MCP.
 *
 * Used both at session creation and when MCP / search-engine config changes
 * mid-session.
 */
export async function buildSessionToolArray(
  ctx: SessionToolContext,
): Promise<AgentTool<any>[]> {
  const [mcpTools, searchConfig, shellConfig] = await Promise.all([
    discoverMCPTools(),
    searchEnginesConfig.getValue(),
    virtualShellSettings.getValue(),
  ]);
  const runSkill = ctx.runSkill.tool;
  const webSearch = createWebSearchTool(enabledSearchEngines(resolveSearchEnginesConfig(searchConfig)));
  const shellTools = resolveVirtualShellSettings(shellConfig).enabled ? [ctx.runShell.tool] : [];
  const pythonTools = ctx.runCode ? [ctx.runCode.tool, createPackageBrowserTabsTool(ctx.sessionId)] : [];
  return [...ctx.getInteractiveTools(), ...sharedTools.map(tool => trackPageTool(ctx.sessionId, tool)), createFsReadFileTool(ctx.sessionId), createOfficeFileTool(ctx.sessionId),
    ...(!unattendedContexts.has(ctx) && import.meta.env.CHROME ? [requestMcpConnection] : []),
    createDraftTaskTool(ctx.sessionId), runSkill, ...shellTools, ...pythonTools, webSearch, ...mcpTools];
}

// Only task-created contexts can be missing this bridge. Ordinary turns reuse their registered bridge.
const unattendedContexts = new WeakSet<SessionToolContext>();

function registerChatQuestions(ctx: SessionToolContext) {
  const { tool, bridge } = createSessionAskUserTool();
  ctx.register(TOOL_ASK_USER, bridge, tool);
  ctx.register(TOOL_MCP_SETUP, ctx.mcpSetup.bridge, ctx.mcpSetup.tool);
  return tool;
}

export async function restoreChatQuestions(ctx: SessionToolContext) {
  if (!unattendedContexts.has(ctx) || await activeTaskRunForSession(ctx.sessionId)) return;
  if (unattendedContexts.delete(ctx)) return registerChatQuestions(ctx);
}

/**
 * Create a session-specific tools array with its own SessionToolContext.
 * Each session gets independent bridges so concurrent sessions don't conflict.
 *
 * Async because MCP tool discovery may need to fetch from remote servers
 * (cached by the manager so subsequent sessions are fast).
 */
export async function createSessionTools(sessionId: string, loadTools = true): Promise<{
  tools: AgentTool<any>[];
  ctx: SessionToolContext;
}> {
  const ctx = new SessionToolContext(sessionId);

  // 自动任务会话没有固定的答复者，保留独立的工具授权流程即可。
  if (await activeTaskRunForSession(sessionId)) unattendedContexts.add(ctx);
  else registerChatQuestions(ctx);

  const tools = loadTools ? await buildSessionToolArray(ctx) : [];

  return { tools, ctx };
}
