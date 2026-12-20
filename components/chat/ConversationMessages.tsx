import { useMemo, type ReactNode } from 'react';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { useBackgroundAgent } from '@/hooks/useBackgroundAgent';
import type { MessageEdit } from '@/lib/agent/composer-display';
import type { BroadcastMessage } from '@/lib/ipc/protocol';
import { isCompactionSummary } from '@/lib/agent/compaction-summary';
import { findToolResult, getAssistantCompletionTime, getAssistantText, getThinkingBlocks, getToolCalls } from '@/lib/agent/message-helpers';
import { isPermissionRequest } from '@/lib/agent/tool-permissions';
import { t } from '@/lib/i18n';
import { readFileOutput, readShellSpillOutput } from '@/lib/tools/file-output';
import { getToolLabel } from '@/lib/tools/labels';
import { isMcpAppResult } from '@/lib/tools/mcp-tool';
import { TOOL_DRAFT_TASK, TOOL_RUN_CODE, TOOL_RUN_PYTHON, TOOL_RUN_SHELL } from '@/lib/tools/names';
import { uiToolRegistry } from '@/lib/tools/ui-registry';
import { AgentMessage, AgentTextBlock, PermissionRequestBlock, ThinkingBlock, UserMessageBubble } from './Message';
import { CompactionReportCard } from './CompactionReportCard';
import { ShellToolCard, parseRunShellDetails } from './ShellToolCard';
import { ToolCard } from './ToolCard';
import { ToolCardWithUI } from './ToolCardWithUI';

type BackgroundAgent = ReturnType<typeof useBackgroundAgent>;
type LiveConversation = Pick<BackgroundAgent, 'pendingTools' | 'pendingPermissions' | 'resolveTool' | 'resolvePermission'> &
  Partial<Pick<BackgroundAgent, 'undoShellCheckpoint'>> &
  Pick<BackgroundAgent['state'], 'branchInfo' | 'isAgentRunning' | 'isCompacting'> & {
  effectiveRunning: boolean;
  quoteMessage: (text: string) => void;
  messageActions: (entryId: string | undefined) => { onFavorite?: () => void; onDelete?: () => void; deleteDisabled?: boolean };
  handleEdit: (entryId: string, edit: MessageEdit) => void;
  handleRetry: (entryId?: string) => void;
  handleFork: (entryId: string) => void;
  handleSwitchBranch: (entryId: string) => void;
  handleRecompact?: (entryId: string, focus: string) => void;
};

interface ConversationMessagesProps {
  messages: readonly BroadcastMessage[];
  sessionId?: string | null;
  taskTranscript?: boolean;
  taskPageUrl?: string;
  localDay?: number;
  live?: LiveConversation;
  archivedFilePaths?: Readonly<Record<string, string>>;
}

/**
 * 交互式工具（如 ask_user）被用户取消时，结果的 `details` 带 `cancelled: true`。
 * `details` 的类型是 `JsonValue`（pi 1.0 起），读字段前要先收窄成对象。
 */
function isCancelledToolResult(tr: ToolResultMessage): boolean {
  const details = tr.details as { cancelled?: unknown } | null | undefined;
  return typeof details === 'object' && details !== null && Boolean(details.cancelled);
}

function ConversationMessages({
  messages, sessionId: activeSessionId, taskTranscript, taskPageUrl,
  localDay = new Date().setHours(0, 0, 0, 0), live, archivedFilePaths,
}: ConversationMessagesProps) {
  const { branchInfo, effectiveRunning, isAgentRunning, isCompacting, pendingPermissions, pendingTools } = live ?? {};
  const firstUser = taskTranscript || taskPageUrl ? messages.findIndex(message => message.role === 'user') : -1;
  const firstFollowUp = taskTranscript ? messages.findIndex((message, i) => i > firstUser && message.role === 'user') : -1;
  const fileOutputs = useMemo(() => {
    const byMessage = new Map<number, readonly string[]>();
    if (!activeSessionId) return byMessage;
    let paths: readonly string[] = [];
    for (const [index, message] of messages.entries()) {
      if (message.role === 'user') paths = [];
      if (message.role === 'toolResult') {
        const path = readFileOutput(message, activeSessionId);
        if (path && !paths.includes(path)) paths = [...paths, path];
      }
      if (message.role === 'assistant' && paths.length) byMessage.set(index, paths);
    }
    return byMessage;
  }, [messages, activeSessionId]);
  const archivedPaths = useMemo(() => archivedFilePaths && Object.keys(archivedFilePaths), [archivedFilePaths]);
  const completedReplies = useMemo(() => {
    const replies = new Set<number>();
    let needsReply = !isAgentRunning && !effectiveRunning;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') needsReply = true;
      if (messages[i].role === 'assistant' && needsReply) {
        replies.add(i);
        needsReply = false;
      }
    }
    return replies;
  }, [messages, isAgentRunning, effectiveRunning]);
  const lastCompactionIndex = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isCompactionSummary(messages[i])) return i;
    }
    return -1;
  }, [messages]);
  return messages.map((msg, idx) => {
    const originalTaskTurn = taskTranscript && (firstFollowUp < 0 || idx < firstFollowUp);
    if (isCompactionSummary(msg)) {
      const entryId = msg.entryId;
      const canRecompact =
        Boolean(live?.handleRecompact) &&
        !taskTranscript &&
        entryId !== undefined &&
        msg.strategy !== 'light' &&
        idx === lastCompactionIndex &&
        !isAgentRunning &&
        !isCompacting;
      return (
        <div key={`compact-${entryId ?? idx}`} data-message-entry-id={entryId}>
          <CompactionReportCard
            summary={msg.summary}
            dropped={msg.dropped}
            strategy={msg.strategy}
            tokensBefore={msg.tokensBefore}
            tokensAfter={msg.tokensAfter}
            durationMs={msg.durationMs}
            prunedCount={msg.prunedCount}
            archivedCount={msg.archivedCount}
            focus={msg.focus}
            archivePaths={msg.archivePaths}
            onRecompact={
              canRecompact && entryId
                ? (focusText) => live?.handleRecompact?.(entryId, focusText)
                : undefined
            }
          />
        </div>
      );
    }

    if (isPermissionRequest(msg)) {
      // isLive = 后台有活 agent 正等这次授权（按 toolCallId 匹配）。
      // 查不到 → 失效态（如 SW 重启后），卡片切换为中性只读态且按钮禁用。
      const liveRequest = pendingPermissions?.get(msg.toolCallId);
      const isLive = !!liveRequest && liveRequest.requestId === msg.requestId;
      return (
        <div key={`perm-${msg.requestId ?? msg.toolCallId}`} data-message-entry-id={msg.entryId}>
          <PermissionRequestBlock
            title={msg.title}
            permissions={msg.permissions}
            sourceCode={msg.sourceCode}
            allowAlways={msg.decision === 'always' || msg.alwaysInConversation === true || (isLive && liveRequest.allowAlways === true)}
            alwaysInConversation={msg.alwaysInConversation}
            alwaysDescription={msg.alwaysScope === 'page-interaction'
              ? t('chat.permission.allowPageInteractionAlways')
              : msg.alwaysScope === 'related' ? t('chat.permission.allowRelatedAlways') : undefined}
            alwaysLabel={msg.toolName === TOOL_RUN_PYTHON || msg.toolName === TOOL_RUN_CODE ? t('chat.permission.allowPythonAlways') : undefined}
            decision={msg.decision}
            isLive={isLive}
            onResolve={isLive ? (decision) => live?.resolvePermission(msg.toolCallId, decision, msg.requestId) : undefined}
          />
          {msg.decision === 'dismissed' && (
            <p className="px-3.5 pt-1 text-xs text-muted-foreground">
              {t('chat.permission.cancelled')}
            </p>
          )}
        </div>
      );
    }

    if (msg.role === 'user') {
      // 编辑入口：消息已落树（有 entryId）且 agent 空闲时才提供——
      // 未落树的乐观消息无处可回卷，运行中编辑会与在途轮冲突。
      const canEdit = live && !originalTaskTurn && msg.entryId !== undefined && !isAgentRunning;
      const entryId = msg.entryId;
      const branch = entryId ? branchInfo?.[entryId] : undefined;
      return (
        <UserMessageBubble
          key={`user-${entryId ?? idx}`}
          taskPageUrl={idx === firstUser ? taskPageUrl : undefined}
          turnStart={idx}
          entryId={entryId}
          onQuote={live?.quoteMessage}
          {...live?.messageActions(entryId)}
          msg={msg}
          sessionId={activeSessionId}
          archivedFilePaths={archivedFilePaths}
          onEdit={canEdit && entryId ? (edit) => live?.handleEdit(entryId, edit) : undefined}
          branch={!originalTaskTurn && branch
            ? {
              index: branch.index,
              count: branch.count,
              disabled: isAgentRunning,
              onPrev: branch.index > 0
                ? () => live?.handleSwitchBranch(branch.siblings[branch.index - 1])
                : undefined,
              onNext: branch.index < branch.count - 1
                ? () => live?.handleSwitchBranch(branch.siblings[branch.index + 1])
                : undefined,
            }
            : undefined}
        />
      );
    }

    if (msg.role === 'assistant') {
      const assistantMsg = msg as AssistantMessage;
      const thinkingBlocks = getThinkingBlocks(assistantMsg);
      const text = getAssistantText(assistantMsg);
      const toolCalls = getToolCalls(assistantMsg);
      const isLast = idx === messages.length - 1;
      // 压缩期间 session_state 仍带 isRunning:true，但本轮还没真正开始流式输出，
      // 须插 !isCompacting 防止在已写完的上一条 assistant 末尾点亮流式光标。
      const isStreaming = isLast && effectiveRunning && !isCompacting;
      const isError = assistantMsg.stopReason === 'error';
      // Aborted: either user clicked stop while streaming (pi-agent-core
      // appends the marker naturally inside `handleRunFailure`), or
      // user clicked stop while a retry was preparing (the background's
      // `commitRetryCancel` appends the same shape manually). One
      // rendering rule covers both paths.
      const isAborted = assistantMsg.stopReason === 'aborted';

      // Show header only for the first assistant message in a consecutive group
      let showHeader = true;
      for (let i = idx - 1; i >= 0; i--) {
        const prev = messages[i];
        if (prev.role === 'toolResult') {
          const tr = prev as ToolResultMessage;
          const info = uiToolRegistry.get(tr.toolName);
          if (info?.renderResultAsUserBubble && !isCancelledToolResult(tr)) break;
          continue;
        }
        // 权限卡片是这一轮中间插入的授权环节，对头折叠「透明」：穿透它
        // 继续往前看，避免把本来连续的 assistant 块劈成两轮、长出重复的头。
        if (isPermissionRequest(prev)) continue;
        if (prev.role === 'assistant') showHeader = false;
        break;
      }

      // 中间工具调用不显示用量行。成功的任务草稿会以工具卡片直接收尾，完成时间取工具回执。
      const turnEnded = completedReplies.has(idx);
      const isTurnClosing =
        turnEnded && assistantMsg.stopReason !== 'toolUse';
      const draft = assistantMsg.stopReason === 'toolUse'
        ? toolCalls.filter(call => call.name === TOOL_DRAFT_TASK)
          .map(call => findToolResult(messages, call.id))
          .find(result => result?.details && !result.isError)
        : undefined;
      const draftCompletedAt = draft && turnEnded
        ? draft.timestamp : undefined;
      const plainText = getAssistantText(assistantMsg).trim();
      const copyText = isTurnClosing && plainText.length > 0 ? plainText : undefined;

      // Aggregate usage across all assistant messages of this turn
      // (walk back to the most recent user message). Each tool round
      // is its own LLM call with its own usage; users want the sum.
      let meta: Parameters<typeof AgentMessage>[0]['meta'];
      if (isTurnClosing || draftCompletedAt !== undefined) {
        let inputTokens = 0;
        let outputTokens = 0;
        let hasInput = true;
        let hasOutput = true;
        let cacheReadTokens = 0;
        let cacheWriteTokens = 0;
        let durationMs: number | undefined = 0;
        for (let i = idx; i >= 0; i--) {
          const m = messages[i];
          if (m.role === 'user') break;
          if (m.role === 'assistant') {
            const am = m as AssistantMessage;
            hasInput &&= Number.isFinite(am.usage?.input) && Number.isFinite(am.usage?.cacheRead) && Number.isFinite(am.usage?.cacheWrite);
            hasOutput &&= Number.isFinite(am.usage?.output);
            inputTokens += am.usage?.input ?? 0;
            outputTokens += am.usage?.output ?? 0;
            cacheReadTokens += am.usage?.cacheRead ?? 0;
            cacheWriteTokens += am.usage?.cacheWrite ?? 0;
            // Only compute a turn-wide rate when every model call has timing.
            durationMs = durationMs !== undefined && am.durationMs !== undefined && Number.isFinite(am.durationMs) && am.durationMs >= 0
              ? durationMs + am.durationMs
              : undefined;
          }
        }
        const completedAt = draftCompletedAt ?? getAssistantCompletionTime(assistantMsg);
        meta = {
          modelLabel: assistantMsg.model,
          inputTokens: hasInput ? inputTokens : undefined,
          outputTokens: hasOutput ? outputTokens : undefined,
          durationMs,
          completion: completedAt === undefined ? undefined : { timestamp: completedAt, localDay },
          cacheReadTokens: hasInput ? cacheReadTokens : undefined,
          cacheWriteTokens: hasInput ? cacheWriteTokens : undefined,
        };
      }

      // Retry：任意已闭合的轮次都可重试（树化后旧回复保留为分支，不再
      // 破坏性截断）。最后一轮沿用旧语义（后台自寻最后一条 user）；历史
      // 轮次需要定位该轮起点的 user 消息 entryId——向前找最近的 user，
      // 找不到（该轮由交互式工具结果驱动等）则不提供入口。
      let turnUserEntryId: string | undefined;
      for (let i = idx - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role === 'user') {
          turnUserEntryId = m.entryId;
          break;
        }
        if (
          m.role === 'toolResult' &&
          uiToolRegistry.get((m as ToolResultMessage).toolName)?.renderResultAsUserBubble &&
          !isCancelledToolResult(m as ToolResultMessage)
        ) {
          // 该轮由交互式工具结果开启，无对应 user 消息（被取消的结果对轮
          // 边界「透明」，与 showHeader 的扫描口径一致）
          break;
        }
      }
      const canRetry =
        live && !originalTaskTurn && isTurnClosing && !isAgentRunning && (isLast || turnUserEntryId !== undefined);
      const onRetry = canRetry
        ? () => live?.handleRetry(isLast ? undefined : turnUserEntryId)
        : undefined;
      // 分叉入口：只在收尾回复上、且消息已落树（有 entryId）时提供。不要求 agent
      // 空闲——fork 不动源树，正在生成的最后一轮本就不是 isTurnClosing。
      // 另外排除消息体里还带 toolCall 的回复（stopReason 为 length / error /
      // aborted 时可能出现）：fork 以该 entry 为叶、不复制其后的 toolResult，
      // 新会话里这些调用会显示成永远 running 的工具卡。
      const forkEntryId = msg.entryId;
      const onFork = live && !originalTaskTurn && isTurnClosing && toolCalls.length === 0 && forkEntryId !== undefined
        ? () => live?.handleFork(forkEntryId)
        : undefined;
      const branch = msg.entryId ? branchInfo?.[msg.entryId] : undefined;

      return (
        <AgentMessage
          key={`asst-${msg.entryId ?? idx}`}
          isStreaming={isStreaming}
          entryId={msg.entryId}
          {...(meta && live?.messageActions(msg.entryId))}
          showHeader={showHeader}
          meta={meta}
          copyText={copyText}
          onRetry={onRetry}
          onQuote={copyText && !isError && !isAborted ? live?.quoteMessage : undefined}
          onFork={onFork}
          branch={meta && !originalTaskTurn && branch
            ? {
              index: branch.index,
              count: branch.count,
              disabled: isAgentRunning,
              onPrev: branch.index > 0
                ? () => live?.handleSwitchBranch(branch.siblings[branch.index - 1])
                : undefined,
              onNext: branch.index < branch.count - 1
                ? () => live?.handleSwitchBranch(branch.siblings[branch.index + 1])
                : undefined,
            }
            : undefined}
        >
          {thinkingBlocks.map((block, i) => (
            <ThinkingBlock key={`t-${idx}-${i}`} content={block.thinking} isLive={isStreaming} />
          ))}
          {text && <AgentTextBlock content={text} streaming={isStreaming} fileOutputPaths={archivedPaths ?? fileOutputs.get(idx)} archivedFilePaths={archivedFilePaths} />}
          {isError && (() => {
            const isProductNotActivated = Boolean(
              assistantMsg.errorMessage && /\bproduct is not activated\b/i.test(assistantMsg.errorMessage),
            );
            return (
              <div className="text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded-lg px-3 py-2 mt-2 whitespace-pre-wrap break-all space-y-1">
                {isProductNotActivated && (
                  <div className="font-medium">
                    {t('chat.session.modelProductNotActivated')}
                  </div>
                )}
                <div className={isProductNotActivated ? 'text-xs opacity-80' : undefined}>
                  {assistantMsg.errorMessage ?? t('chat.session.modelError')}
                </div>
              </div>
            );
          })()}
          {/* Generic tool rendering */}
          {toolCalls.map((tc) => {
            const uiInfo = uiToolRegistry.get(tc.name);
            const toolResult = messages.find((candidate, index): candidate is ToolResultMessage & { entryId?: string } =>
              index > idx && candidate.role === 'toolResult' && (candidate as ToolResultMessage).toolCallId === tc.id);
            const renderTool = (card: ReactNode) => (
              <div key={tc.id} data-message-entry-id={toolResult?.entryId}>{card}</div>
            );

            // Interactive tool — render via UI registry
            if (uiInfo) {
              const pending = pendingTools?.get(tc.name);
              const isPending = !!pending && pending.toolCallId === tc.id;
              return renderTool(
                <uiInfo.Component
                  key={`tool-${tc.id}`}
                  toolCallId={tc.id}
                  args={isPending ? pending.args : tc.arguments}
                  isPending={isPending}
                  toolResult={toolResult}
                  onResolve={isPending ? (response: any) => live?.resolveTool(tc.name, response) : undefined}
                />
              );
            }

            // Non-interactive tool — render as ToolCard

            // MCP App branch: if the tool result carries a UI
            // resource reference (set by `createMCPAgentTool`
            // when the original tool declared `_meta.ui.resourceUri`),
            // swap to ToolCardWithUI for inline iframe render.
            // While the result is still in-flight, fall through
            // to ToolCard so the spinner shows — switching only
            // once we have something to feed the iframe.
            //
            // Use a structural guard rather than a cast: `details`
            // is only `JsonValue` (per `ToolResultMessage`), so a
            // truthy check would let a corrupted IDB row or
            // an off-spec server's bogus payload reach the iframe
            // and produce a vague fetch failure downstream.
            if (live && toolResult?.details && isMcpAppResult(toolResult.details)) {
              // Synthesise the SDK's `CallToolResult` wire shape
              // from the existing message fields — we deliberately
              // don't persist a second copy on `details.mcpApp`,
              // see JSDoc on `MCPAppDetails` for the storage
              // motivation.
              const synthesizedToolResult: CallToolResult = {
                content: toolResult.content as CallToolResult['content'],
                ...(toolResult.details.structured !== undefined
                  ? { structuredContent: toolResult.details.structured as Record<string, unknown> }
                  : {}),
                isError: toolResult.isError,
              };
              return renderTool(
                <ToolCardWithUI
                  key={`tool-${tc.id}`}
                  label={getToolLabel(tc.name, tc.arguments)}
                  // Real MCP tool name (e.g. `create_diagram`), not
                  // the agent-runtime slug `mcp__drawio__create_diagram`.
                  // The slug is sanitized for provider name limits;
                  // the View receives this via `ui/notifications/tool-*`
                  // and SEP-1865 expects the real name so apps that
                  // dispatch on `tool` recognise it.
                  toolName={toolResult.details.tool}
                  serverId={toolResult.details.server.id}
                  mcpApp={toolResult.details.mcpApp}
                  toolResult={synthesizedToolResult}
                />
              );
            }

            const status = toolResult
              ? (toolResult.isError ? 'error' : 'done')
              : (isAborted || !live ? 'cancelled' : 'running');
            const resultText = toolResult
              ? toolResult.content
                  .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                  .map(b => b.text)
                  .join('\n') || undefined
              : undefined;
            const outputPath = activeSessionId && toolResult ? readFileOutput(toolResult, activeSessionId) : undefined;
            const resolvedOutputPath = outputPath && (archivedFilePaths ? archivedFilePaths[outputPath] : outputPath);

            if (tc.name === TOOL_RUN_SHELL) {
              const shellDetails = parseRunShellDetails(toolResult?.details);
              const spillPath = activeSessionId && toolResult ? readShellSpillOutput(toolResult, activeSessionId) : undefined;
              const resolvedSpillPath = spillPath && (archivedFilePaths ? archivedFilePaths[spillPath] : spillPath);
              const handleUndo = !archivedFilePaths && !originalTaskTurn ? live?.undoShellCheckpoint : undefined;
              return renderTool(
                <ShellToolCard
                  key={`tool-${tc.id}`}
                  status={status}
                  args={tc.arguments ?? {}}
                  details={shellDetails}
                  result={resultText}
                  outputFilePath={resolvedOutputPath}
                  spillPath={resolvedSpillPath}
                  sessionId={activeSessionId}
                  archivedFilePaths={archivedFilePaths}
                  onUndo={handleUndo}
                />
              );
            }

            const label = getToolLabel(tc.name, tc.arguments);
            const argsStr = JSON.stringify(tc.arguments, null, 2);
            const resultImages = toolResult
              ? toolResult.content
                  .filter((b): b is { type: 'image'; data: string; mimeType: string } => b.type === 'image')
              : undefined;
            return renderTool(
              <ToolCard
                key={`tool-${tc.id}`}
                label={label}
                status={status}
                args={argsStr}
                result={resultText}
                images={resultImages}
                outputFilePath={resolvedOutputPath}
              />
            );
          })}
          {/* Cancelled marker sits after the tool cards, matching the text -> tool card -> cancelled timeline */}
          {isAborted && (
            <div className="text-xs text-muted-foreground italic mt-2">
              {t('chat.session.cancelled')}
            </div>
          )}
        </AgentMessage>
      );
    }

    // Generic: render interactive tool results as user bubbles
    if (msg.role === 'toolResult') {
      const tr = msg as ToolResultMessage;
      const info = uiToolRegistry.get(tr.toolName);
      if (info?.renderResultAsUserBubble && !isCancelledToolResult(tr)) {
        const text = tr.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map(b => b.text)
          .join('');
        if (text) {
          return (
            <UserMessageBubble key={`tr-${idx}`} entryId={msg.entryId}>
              {text}
            </UserMessageBubble>
          );
        }
      }
      return null;
    }

    return null;
  });
}

export { ConversationMessages };
