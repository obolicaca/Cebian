import { Type } from 'typebox';
import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core';
import { extractUserAttachments } from '@/lib/agent/message-helpers';
import type { ToolGate } from '@/lib/agent/tool-permissions';
import { t } from '@/lib/i18n';
import { pythonAlwaysAllow } from '@/lib/persistence/storage';
import { TOOL_RUN_PYTHON } from './names';
import { executePythonSkill } from './run-python-skill';
import { MAX_PYTHON_SOURCE_LENGTH } from './python-skill-protocol';

const parameters = Type.Object({
  code: Type.Optional(Type.String({
    minLength: 1,
    maxLength: MAX_PYTHON_SOURCE_LENGTH,
    description: 'Complete inline Python source to execute. Use attachment instead for a .py file.',
  })),
  attachment: Type.Optional(Type.String({
    description: 'Exact filename of a .py file attached to the current user message.',
  })),
});

function resolveSource(input: { code?: string; attachment?: string }, messages: readonly AgentMessage[]): string {
  const { code, attachment } = input;
  if (code !== undefined && attachment === undefined) return code;
  if (code !== undefined || !attachment?.toLowerCase().endsWith('.py')) {
    throw new Error('Provide either inline Python code or one attached .py filename.');
  }
  const user = messages.findLast((message) => message.role === 'user');
  const files = user ? extractUserAttachments(user).files.filter((file) => file.name === attachment) : [];
  if (files.length !== 1 || files[0].content === undefined) {
    throw new Error('Expected exactly one matching .py attachment on the current user message.');
  }
  return files[0].content;
}

export function createSessionRunPython() {
  const approvals = new Map<string, {
    source: string;
    input: { code?: string; attachment?: string };
    approved: boolean;
    removeAbortListener?: () => void;
  }>();

  function discard(toolCallId: string): void {
    approvals.get(toolCallId)?.removeAbortListener?.();
    approvals.delete(toolCallId);
  }

  const tool: AgentTool<typeof parameters> = {
    name: TOOL_RUN_PYTHON,
    label: 'Run Python',
    description:
      'Run Python offline using the bundled Pyodide sandbox when the user asks to execute Python. ' +
      'For a .py file attached to the current message, pass attachment as the exact filename, without copying its contents. ' +
      'For pasted code or an explicitly requested snippet, pass code without Markdown fences. ' +
      'Execution requires user approval in chat or a saved Python grant. ' +
      'Use print() for output and assign a JSON-compatible value to result for structured output. ' +
      'The sandbox provides the standard library and has no host filesystem or network access.',
    parameters,
    async execute(toolCallId, { code, attachment }, signal) {
      const approval = approvals.get(toolCallId);
      discard(toolCallId);
      signal?.throwIfAborted();
      if (!approval?.approved || approval.input.code !== code || approval.input.attachment !== attachment) {
        throw new Error('This Python source has not been approved. Request permission again.');
      }
      const result = await executePythonSkill(approval.source, {}, signal);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], details: {} };
    },
  };

  const gate = {
    toolName: TOOL_RUN_PYTHON,
    async check(args, toolCallId, messages = []) {
      discard(toolCallId);
      const { code, attachment } = args as { code?: string; attachment?: string };
      const input = { code, attachment };
      const source = resolveSource(input, messages);
      if (!source.trim() || source.length > MAX_PYTHON_SOURCE_LENGTH) {
        throw new Error('Python source is empty or exceeds the input limit.');
      }
      approvals.set(toolCallId, { source, input, approved: false });
      if (await pythonAlwaysAllow.getValue() === true) return { needsGrant: false };
      return {
        needsGrant: true,
        request: {
          title: t('chat.permission.runPython'),
          permissions: ['python.offline'],
          requestId: crypto.randomUUID(),
          sourceCode: source,
        },
      };
    },
    async persistGrant() {
      await pythonAlwaysAllow.setValue(true);
    },
    approveExecution(toolCallId, signal) {
      const approval = approvals.get(toolCallId);
      if (!approval) throw new Error('Python approval expired.');
      approval.approved = true;
      if (signal) {
        const onAbort = () => discard(toolCallId);
        signal.addEventListener('abort', onAbort, { once: true });
        approval.removeAbortListener = () => signal.removeEventListener('abort', onAbort);
      }
    },
    discard,
  } satisfies ToolGate;

  return { tool, gate };
}
