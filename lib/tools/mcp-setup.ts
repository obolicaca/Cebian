import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { extractUserText } from '@/lib/agent/message-helpers';
import type { ToolGate } from '@/lib/agent/tool-permissions';
import { t } from '@/lib/i18n';
import { readMcpSetupSource, type McpSetupSource } from '@/lib/mcp/chat-source';
import { getMCPManager } from '@/lib/mcp/manager';
import { cancelMcpDraft, createMcpDraft, reviseMcpDraft, saveMcpDraft, type McpDraft, type McpDraftRevision,
  type McpDraftSaveRow, type McpDraftSelection } from '@/lib/mcp/setup';
import { createInteractiveBridge, INTERACTIVE_CANCELLED } from './interactive-bridge';
import { TOOL_MCP_SETUP } from './names';

const parameters = Type.Object({}, { additionalProperties: false });

interface McpSetupChatRequest {
  requestId: string;
  draft?: McpDraft;
  invalidInput?: boolean;
  origin?: string;
  chooseLink?: boolean;
}

type McpSetupChatResponse = { requestId: string } & (
  { kind: 'cancel' }
  | { kind: 'preview'; text: string }
  | { kind: 'revise'; key: string; patch: McpDraftRevision }
  | { kind: 'read_link' | 'use_endpoint' }
  | { kind: 'save'; selections: McpDraftSelection[] }
);

type McpSetupChatRow = McpDraftSaveRow & {
  name: string;
  verification?: 'connected' | 'pending' | 'needsAttention' | 'disconnected';
  discovered?: number;
};

interface McpSetupChatDetails {
  cancelled?: boolean;
  rows: McpSetupChatRow[];
}

function output(details: McpSetupChatDetails) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(details) }], details };
}

async function verify(row: McpDraftSaveRow, name: string): Promise<McpSetupChatRow> {
  if (!row.serverId || row.status === 'saved_incomplete') return { ...row, name };
  if (row.enabled === false) return { ...row, name, verification: 'disconnected' };
  let timer: number | undefined;
  try {
    const tools = await Promise.race([
      getMCPManager().getTools(row.serverId),
      new Promise<undefined>(resolve => { timer = setTimeout(resolve, 8_000); }),
    ]);
    return tools ? { ...row, name, verification: 'connected', discovered: tools.length }
      : { ...row, name, verification: 'pending' };
  } catch {
    return { ...row, name, verification: 'needsAttention' };
  } finally {
    clearTimeout(timer);
  }
}

function createSessionMcpSetup(sessionId: string) {
  const bridge = createInteractiveBridge<McpSetupChatRequest, McpSetupChatResponse>();
  const owner = `chat:${sessionId}`;
  let prepared: { source: McpSetupSource; prompt: string } | undefined;
  const calls = new Map<string, McpSetupSource>();

  function takeRequest(id: string, messages: Parameters<ToolGate['check']>[2]) {
    const latest = messages?.findLast(message => message.role === 'user');
    if (!prepared || !latest || extractUserText(latest) !== prepared.prompt) return false;
    calls.set(id, prepared.source);
    prepared = undefined;
    return true;
  }

  const gate: ToolGate = {
    toolName: TOOL_MCP_SETUP,
    async check(_args, id, messages) {
      if (!takeRequest(id, messages)) throw new Error('The current user message did not request MCP setup.');
      return { needsGrant: false };
    },
    async classify(_args, id, messages) {
      return takeRequest(id, messages) ? { kind: 'ordinary', title: '', permissions: [] }
        : { kind: 'blocked', reason: 'The current user message did not request MCP setup.' };
    },
    discard(id) { calls.delete(id); },
  };

  const tool: AgentTool<typeof parameters, McpSetupChatDetails> = {
    name: TOOL_MCP_SETUP,
    get label() { return t('tools.connectMcpService'); },
    description: 'Use immediately when the latest user message asks to preview the MCP configuration they supplied. The extension presents a save confirmation and returns the connection status. Arguments are always empty. Do not read configuration or collect credentials via other tools.',
    parameters,
    executionMode: 'sequential',
    async execute(id, _args, signal) {
      let source = calls.get(id);
      calls.delete(id);
      if (!source) throw new Error('MCP setup must start from the current user request.');
      signal?.throwIfAborted();
      const origin = 'url' in source ? URL.parse(source.url)?.origin : source.kind === 'page' ? source.page?.origin : undefined;
      let unresolvedLink = source.kind === 'link' ? source.url : undefined;
      let draft = await readMcpSetupSource(source).then(text => text.trim() ? createMcpDraft({ text }, owner) : undefined)
        .catch(() => undefined);
      source = undefined;
      let invalidInput = false;
      try {
        while (!signal?.aborted) {
          const requestId = crypto.randomUUID();
          const answer = await bridge.request(id, { draft, requestId, invalidInput, origin, chooseLink: !!unresolvedLink }, signal);
          if (answer === INTERACTIVE_CANCELLED || answer?.kind === 'cancel' || answer?.requestId !== requestId) break;
          invalidInput = false;
          if (unresolvedLink && (answer.kind === 'read_link' || answer.kind === 'use_endpoint')) {
            const url = unresolvedLink;
            unresolvedLink = undefined;
            const text = answer.kind === 'read_link' ? await readMcpSetupSource({ kind: 'url', url }).catch(() => '') : `URL: ${url}`;
            draft = text.trim() ? await createMcpDraft({ text }, owner).catch(() => undefined) : undefined;
            continue;
          }
          if (answer.kind === 'preview' && typeof answer.text === 'string') {
            unresolvedLink = undefined;
            if (draft) await cancelMcpDraft(draft.draftId, owner).catch(() => undefined);
            draft = await createMcpDraft({ text: answer.text }, owner).catch(() => undefined);
            invalidInput = !draft;
            continue;
          }
          if (draft && answer.kind === 'revise') {
            const updated = await reviseMcpDraft(draft.draftId, answer.key, answer.patch, owner).catch(() => undefined);
            if (updated) draft = updated;
            else invalidInput = true;
            continue;
          }
          if (answer.kind !== 'save' || !draft || !Array.isArray(answer.selections) || !answer.selections.length) break;
          signal?.throwIfAborted();
          const saved = await saveMcpDraft(draft.draftId, answer.selections, owner).catch(() => undefined);
          if (!saved) {
            await cancelMcpDraft(draft.draftId, owner).catch(() => undefined);
            draft = undefined;
            invalidInput = true;
            continue;
          }
          const names = new Map(draft.rows.map(row => [row.key, row.name]));
          draft = undefined;
          if (saved.rows.every(row => ['blocked', 'failed', 'stale', 'skipped'].includes(row.status))) {
            throw new Error('No MCP configuration was saved. Open a fresh preview and check the selected servers.');
          }
          const rows = await Promise.all(saved.rows.map(row => verify(row, names.get(row.key) ?? 'MCP')));
          return output({ rows });
        }
      } finally {
        if (draft) await cancelMcpDraft(draft.draftId, owner).catch(() => undefined);
      }
      return output({ cancelled: true, rows: [] });
    },
  };

  return {
    tool, bridge, gate,
    prepare(source?: McpSetupSource, prompt?: string) {
      prepared = source && prompt ? { source, prompt } : undefined;
      calls.clear();
    },
  };
}

export { createSessionMcpSetup };
export type { McpSetupChatDetails, McpSetupChatRequest, McpSetupChatResponse };
