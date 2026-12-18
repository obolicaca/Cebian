import { wrapComposerDisplay, type ComposerDisplay, type MessageEdit } from '@/lib/agent/composer-display';
import { normalizeApprovalPolicy, type ApprovalPolicy } from '@/lib/agent/approval-policy';
import { findTabReferences } from '@/lib/agent/tab-references';

// Hook: connects sidepanel to the background session manager via chrome.runtime Port.
// Replaces useAgentLifecycle + useSessionManager.

import { useState, useRef, useEffect, useCallback } from 'react';
import { toast } from 'sonner';
import {
  CLIENT_PORT,
  type BranchEntryInfo,
  type BroadcastMessage,
  type ClientMessage,
  type CompactionStrategy,
  type ContextUsage,
  type FollowUpSuggestionView,
  type QueuedPrompt,
  type QueuedPromptView,
  type QueueMove,
  type ServerMessage,
  type SessionSnapshot,
  type TurnSettings,
} from '@/lib/ipc/protocol';
import type { ShellUndoResult } from '@/lib/shell/types';
import { buildTextPrefix, type Attachment } from '@/lib/agent/attachments';
import type { FollowUpDelivery } from '@/lib/persistence/storage';
import { buildSlashPromptBlock, type SlashPrompt } from '@/lib/ai-config/slash-prompt';
import { buildSelectedSkillNamesBlock, SELECTED_SKILLS_ONLY_REQUEST, type SelectedSkill } from '@/lib/ai-config/selected-skills';
import { wrapUserRequest } from '@/lib/agent/prompt-envelope';
import { applyStreamOps } from '@/lib/agent/stream-replica';
import type { PermissionRequest } from '@/lib/agent/tool-permissions';
import { replaceUserText, truncateForRetry } from '@/lib/agent/message-helpers';
import type { Message } from '@earendil-works/pi-ai';
import { t } from '@/lib/i18n';
import { recorderChannel } from '@/lib/recorder/sidepanel-channel';
import { mcpAppResourceChannel } from '@/lib/mcp/sidepanel-channel';
import { sessionListChannel } from '@/lib/agent/session-list-channel';
import { publishTasks } from './useLiveTasks';
import { myInstanceId } from '@/lib/ipc/instance-id';

// ─── State ───

export interface AgentPortState {
  /** 广播形态：消息 + 可选的树 entryId（消息编辑用它定位；乐观 / 流式消息没有）。 */
  messages: BroadcastMessage[];
  /** 当前分支的分支点信息（稀疏，键为 entryId）。只在结构可能变化的帧下发，
   *  缺省帧保持上一次的值。 */
  branchInfo: Record<string, BranchEntryInfo>;
  followUpSuggestion?: FollowUpSuggestionView | null;
  sourceAnchorResult?: Extract<ServerMessage, { type: 'source_anchor_result' }>;
  isAgentRunning: boolean;
  /** 后台正在执行发送前的上下文压缩时为 true。用于驱动一个与普通思考态不同的
   *  「压缩中」指示。 */
  isCompacting: boolean;
  sessionId: string | null;
  sessionTitle: string;
  approvalPolicy: ApprovalPolicy;
  approvalPolicySaving: boolean;
  connected: boolean;
  /** Last error message from the agent, cleared on next prompt. */
  lastError: string | null;
  /** 当前上下文占用；后台在全量边界后单独补帧下发。`null` = 还没收到过。 */
  contextUsage: ContextUsage | null;
  /** 任务运行中发出、由后台保管的排队 / 插话消息（issue #96），以后台 `queue_updated` 为准。 */
  queue: QueuedPromptView[];
  /** 上一轮异常结束，队列不会自动发出。 */
  queuePaused: boolean;
}

// ─── Pending interactive tool info (for UI rendering) ───

export interface PendingToolInfo {
  toolCallId: string;
  args: any;
}

// 权限提示卡片的请求形状（PermissionRequest）来自 @/lib/agent/tool-permissions，
// UI 需要时直接从那里 import；本 hook 仅在内部按 toolCallId 维护活 pending。

export type PromptDispatchResult =
  | { status: 'dispatched'; sessionId?: string | null }
  | { status: 'notDispatched'; reason: 'empty' | 'unavailable'; tabFailure?: { ids: string[]; reason: string } };

/** 取回一条排队消息的结果：`gone` = 已不在队列（已发出 / 被别的窗口取走或删除），
 *  `unavailable` = 没连上后台或等回包时端口断了。 */
export type QueueTakeResult =
  | { status: 'taken'; prompt: QueuedPrompt }
  | { status: 'gone' }
  | { status: 'unavailable' };

const PROMPT_RECONNECT_TIMEOUT_MS = 1_500;

// ─── Callbacks ───

export interface AgentPortCallbacks {
  onSessionCreated?: (sessionId: string, title: string) => void;
  onSessionLoaded?: (session: SessionSnapshot | null) => void;
  /** 重新订阅一个仍有活 agent 的会话时，后台走 `session_state`（带消息但非完整
   *  会话行）。这里把该会话的 provider / model / 思考档单独回传，供上层回填本地的
   *  turn 草稿——与 `onSessionLoaded` 对齐，修复「发消息后进设置再返回模型被重置」。 */
  onSessionSettings?: (provider: string, model: string, thinkingLevel: string) => void;
  /** `session_fork` 成功（issue #60）：`sessionId` 是**新**会话。上层据此跳转；hook 本身
   *  不切换 `state.sessionId`——新会话内容在后台，由路由变化触发的普通 subscribe 拉取。 */
  onSessionForked?: (sessionId: string, title: string) => void;
}

// ─── Hook ───

const approvalPreferenceKey = 'cebian.chat.lastApprovalPolicy';
function newChatApprovalPolicy(): ApprovalPolicy {
  try { return normalizeApprovalPolicy(localStorage.getItem(approvalPreferenceKey)); }
  catch { return 'ask'; }
}
function rememberApprovalPolicy(policy: ApprovalPolicy) {
  try { localStorage.setItem(approvalPreferenceKey, policy); }
  catch { toast.error(t('chat.approval.saveFailed')); }
}

export function useBackgroundAgent(callbacks: AgentPortCallbacks) {
  const [state, setState] = useState<AgentPortState>(() => ({
    messages: [],
    branchInfo: {},
    isAgentRunning: false,
    isCompacting: false,
    sessionId: null,
    sessionTitle: '',
    approvalPolicy: newChatApprovalPolicy(),
    approvalPolicySaving: false,
    connected: false,
    lastError: null,
    contextUsage: null,
    queue: [],
    queuePaused: false,
  }));

  const [pendingTools, setPendingTools] = useState<Map<string, PendingToolInfo>>(new Map());

  // Live permission prompts keyed by toolCallId. Drives the answerable-vs-expired
  // distinction for permissionRequest cards: a card whose toolCallId is absent
  // here has no live agent awaiting it.
  const [pendingPermissions, setPendingPermissions] = useState<Map<string, PermissionRequest>>(new Map());

  const portRef = useRef<chrome.runtime.Port | null>(null);
  const followUpRequest = useRef<{
    requestId: string;
    sessionId: string;
    sourceEntryId: string;
    resolve: (applied: boolean) => void;
  } | null>(null);
  const resetFollowUp = useCallback(() => {
    followUpRequest.current?.resolve(false);
    followUpRequest.current = null;
    setState(prev => prev.followUpSuggestion ? { ...prev, followUpSuggestion: null } : prev);
  }, []);
  const promptAcksRef = useRef(new Map<string, (accepted: boolean, tabFailure?: { ids: string[]; reason: string }) => void>());
  const sessionIdRef = useRef<string | null>(null);
  // 保存确认可能早于订阅快照。只略过本次请求的旧快照，后续状态帧仍可同步档位。
  const approvalWriteRef = useRef<string | null>(null);
  const confirmedApprovalPolicy = useRef<ApprovalPolicy>(state.approvalPolicy);
  const approvalSnapshotRef = useRef<'pending' | 'superseded' | null>(null);
  const announcedSessionIdRef = useRef<string | null>(null);
  const settlePromptAcks = useCallback(() => {
    const waiters = [...promptAcksRef.current.values()];
    promptAcksRef.current.clear();
    for (const resolve of waiters) resolve(false);
    return waiters.length > 0;
  }, []);
  // 分叉在途标记（issue #60）：分叉要复制树路径与整个工作区、不是瞬时的，而按钮没有
  // 乐观隐藏，双击会建出两个副本。回包（成功 / 失败）或端口断开时清掉。
  const forkPendingRef = useRef(false);
  // 在途的「取回排队消息去编辑」：按排队项 id 等后台的 `queue_taken` 回包（后台总会回）。
  // 同一条重复点击复用同一个 promise；端口断开时以 unavailable 收场。
  const takeRequestsRef = useRef<Map<string, {
    promise: Promise<QueueTakeResult>;
    resolve: (result: QueueTakeResult) => void;
  }>>(new Map());
  /** 在途的虚拟 Shell 检查点撤销请求：按 checkpointId 去重，并按 requestId 精确匹配后台 `shell_undo_result`。 */
  const shellUndoRequestsRef = useRef<Map<string, {
    sessionId: string;
    requestId: string;
    promise: Promise<ShellUndoResult>;
    resolve: (result: ShellUndoResult) => void;
  }>>(new Map());
  const settleShellUndoWaiters = useCallback((fallback?: ShellUndoResult) => {
    const requests = Array.from(shellUndoRequestsRef.current.values());
    shellUndoRequestsRef.current.clear();
    const result: ShellUndoResult = fallback ?? { ok: false, reason: 'error', error: t('chat.session.notConnected') };
    for (const request of requests) request.resolve(result);
  }, []);
  // 本次 subscribe 之后收到的当前会话改名。冷加载快照（session_loaded / 首帧 session_state）
  // 是后台在收到 subscribe 时读的行，若别的窗口在这之后改了名，广播先到、快照后到，快照里的
  // 旧标题会把新名盖回去——快照到达时若已有更新的改名，以改名为准。
  const renamedSinceSubscribeRef = useRef<{ sessionId: string; title: string } | null>(null);
  const connectedWaitersRef = useRef<Set<(connected: boolean) => void>>(new Set());
  const scheduleRetryRef = useRef<(() => void) | null>(null);
  // 流式副本漂移时的重同步：重发 subscribe 拉权威快照（session_state）。
  // 幂等 + 1s 时间去重——它可能从 setState updater 里被调用（含 StrictMode
  // 双调用），重复触发的代价只是一帧多余的快照。
  const lastResyncAtRef = useRef(0);
  const requestResyncRef = useRef<((sessionId: string) => void) | null>(null);
  requestResyncRef.current = (sessionId: string) => {
    // updater 可能延迟到会话已切换后才执行——重发过期会话的 subscribe 会把
    // background 的 viewer 路由改回旧会话，新会话从此收不到广播。只为当前
    // 会话重同步
    if (sessionIdRef.current !== sessionId) return;
    const now = Date.now();
    if (now - lastResyncAtRef.current < 1_000) return;
    lastResyncAtRef.current = now;
    approvalSnapshotRef.current = 'pending';
    portRef.current?.postMessage({ type: 'subscribe', sessionId } satisfies ClientMessage);
  };
  // Stable callback refs to avoid re-creating the port listener
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  // Connect to background on mount, with auto-reconnect on disconnect.
  useEffect(() => {
    let unmounted = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryCount = 0;
    const MAX_RETRY_DELAY = 30_000;
    const BASE_DELAY = 500;

    const readApprovalSnapshot = (value: unknown) => {
      const superseded = approvalSnapshotRef.current === 'superseded';
      approvalSnapshotRef.current = null;
      if (superseded) return undefined;
      confirmedApprovalPolicy.current = normalizeApprovalPolicy(value);
      return confirmedApprovalPolicy.current;
    };

    const handleMessage = (msg: ServerMessage) => {
      if (unmounted) return;
      const isCurrentSession = (sessionId: string | null | undefined) =>
        sessionId != null && sessionId === sessionIdRef.current;
      switch (msg.type) {
        case 'task_activity':
          publishTasks(msg.tasks);
          break;
        case 'follow_up_suggestion': {
          if (!isCurrentSession(msg.sessionId)) break;
          if (msg.suggestion && followUpRequest.current && followUpRequest.current.sourceEntryId !== msg.suggestion.sourceEntryId) resetFollowUp();
          setState(prev => ({ ...prev, followUpSuggestion: msg.suggestion }));
          break;
        }
        case 'follow_up_consumed': {
          const request = followUpRequest.current;
          if (request && isCurrentSession(msg.sessionId) && request.sessionId === msg.sessionId &&
              request.requestId === msg.requestId && request.sourceEntryId === msg.sourceEntryId) {
            followUpRequest.current = null;
            request.resolve(msg.applied);
          }
          break;
        }
        case 'prompt_ack': {
          const resolve = promptAcksRef.current.get(msg.requestId);
          promptAcksRef.current.delete(msg.requestId);
          resolve?.(msg.accepted, msg.tabFailure);
          if (!msg.accepted && msg.error) toast.error(msg.error);
          break;
        }
        case 'connected': {
          retryCount = 0;
          // 新端口上不可能收到旧端口的分叉回包：无论旧端口是怎么失效的（onDisconnect
          // 或发送抛错后被置空），都在这里复位在途标记，避免分叉被永久拒绝。
          forkPendingRef.current = false;
          setState(prev => ({ ...prev, connected: true, lastError: null }));
          const waiters = Array.from(connectedWaitersRef.current);
          connectedWaitersRef.current.clear();
          for (const resolve of waiters) resolve(true);
          break;
        }

        case 'approval_policy_updated': {
          if (!isCurrentSession(msg.sessionId)) break;
          if (approvalSnapshotRef.current === 'pending') {
            approvalSnapshotRef.current = 'superseded';
          }
          if (approvalWriteRef.current === msg.requestId) {
            approvalWriteRef.current = null;
            if (msg.failed) toast.error(t('chat.approval.saveFailed'));
            else rememberApprovalPolicy(normalizeApprovalPolicy(msg.approvalPolicy));
          }
          confirmedApprovalPolicy.current = normalizeApprovalPolicy(msg.approvalPolicy);
          setState(prev => ({
            ...prev,
            approvalPolicy: normalizeApprovalPolicy(msg.approvalPolicy),
            approvalPolicySaving: approvalWriteRef.current !== null,
          }));
          break;
        }

        case 'session_state': {
          if (!isCurrentSession(msg.sessionId)) break;
          if (msg.pendingTools) {
            const next = new Map<string, PendingToolInfo>();
            for (const pending of msg.pendingTools) {
              next.set(pending.toolName, {
                toolCallId: pending.toolCallId,
                args: pending.args,
              });
            }
            setPendingTools(next);
          }
          if (msg.pendingPermissions) {
            const nextPerms = new Map<string, PermissionRequest>();
            for (const req of msg.pendingPermissions) {
              nextPerms.set(req.toolCallId, req);
            }
            setPendingPermissions(nextPerms);
          }
          const snapshotPolicy = msg.approvalPolicy !== undefined || msg.title !== undefined
            ? readApprovalSnapshot(msg.approvalPolicy)
            : undefined;
          setState(prev => ({
            ...prev,
            sessionId: msg.sessionId,
            approvalPolicy: snapshotPolicy ?? prev.approvalPolicy,
            // Title is only included on initial subscribe (loaded from DB);
            // mid-stream rebuild broadcasts omit it, so preserve the existing
            // value rather than wiping the header.
            ...(msg.title !== undefined
              ? {
                  sessionTitle: renamedSinceSubscribeRef.current?.sessionId === msg.sessionId
                    ? renamedSinceSubscribeRef.current.title
                    : msg.title,
                }
              : {}),
            messages: msg.messages,
            // 分支信息只在结构可能变化的帧携带；缺省帧保持现值，避免切换器闪没
            branchInfo: msg.branchInfo ?? prev.branchInfo,
            isAgentRunning: msg.isRunning,
            isCompacting: msg.isCompacting ?? false,
          }));
          // 模型字段同样仅首次订阅携带（mid-stream rebuild 省略），用以回填 turn 草稿。
          if (msg.provider !== undefined) {
            callbacksRef.current.onSessionSettings?.(msg.provider, msg.model ?? '', msg.thinkingLevel ?? '');
          }
          break;
        }

        case 'agent_start':
          if (!isCurrentSession(msg.sessionId)) break;
          resetFollowUp();
          setState(prev => ({ ...prev, isAgentRunning: true, isCompacting: false }));
          break;

        case 'context_usage':
          if (!isCurrentSession(msg.sessionId)) break;
          setState(prev => ({ ...prev, contextUsage: msg.contextUsage }));
          break;

        case 'stream_ops':
          if (!isCurrentSession(msg.sessionId)) break;
          setState(prev => {
            const next = applyStreamOps(prev.messages, msg.ops);
            if (next === null) {
              // 副本漂移（正常流程不该发生）：保持现状，请求重新订阅拉取
              // 权威快照。副本在 message_end / agent_end 的全量 transcript
              // 边界也会被整体校正，这里只是提前自愈。
              // 在 updater 里发起副作用不理想，但 requestResync 幂等且带
              // 时间去重（StrictMode 双调用也只发一次），坏处有界。
              requestResyncRef.current?.(msg.sessionId);
              return prev;
            }
            return { ...prev, messages: next };
          });
          break;

        case 'message_end':
          if (!isCurrentSession(msg.sessionId)) break;
          setState(prev => ({ ...prev, messages: msg.messages }));
          break;

        case 'message_entries':
          if (!isCurrentSession(msg.sessionId)) break;
          setState(prev => {
            const messages = [...prev.messages];
            let changed = false;
            for (const { index, entryId, role, timestamp } of msg.entries) {
              const message = messages[index];
              if (!message || message.entryId || message.role !== role || message.timestamp !== timestamp) continue;
              messages[index] = { ...message, entryId };
              changed = true;
            }
            return changed ? { ...prev, messages } : prev;
          });
          break;

        case 'agent_end':
          if (!isCurrentSession(msg.sessionId)) break;
          setState(prev => ({
            ...prev,
            messages: msg.messages,
            branchInfo: msg.branchInfo ?? prev.branchInfo,
            isAgentRunning: false,
            isCompacting: false,
          }));
          setPendingTools(new Map());
          setPendingPermissions(new Map());
          break;

        case 'tool_pending':
          if (!isCurrentSession(msg.sessionId)) break;
          setPendingTools(prev => {
            const next = new Map(prev);
            next.set(msg.toolName, { toolCallId: msg.toolCallId, args: msg.args });
            return next;
          });
          break;

        case 'tool_resolved':
          if (!isCurrentSession(msg.sessionId)) break;
          setPendingTools(prev => {
            const next = new Map(prev);
            next.delete(msg.toolName);
            return next;
          });
          break;

        case 'shell_undo_result': {
          const request = shellUndoRequestsRef.current.get(msg.checkpointId);
          if (
            request
            && request.sessionId === msg.sessionId
            && request.requestId === msg.requestId
          ) {
            shellUndoRequestsRef.current.delete(msg.checkpointId);
            request.resolve(msg.result);
          }
          break;
        }

        case 'session_created':
          if (!isCurrentSession(msg.sessionId)) break;
          announcedSessionIdRef.current = msg.sessionId;
          setPendingTools(new Map());
          setPendingPermissions(new Map());
          setState(prev => ({
            ...prev,
            sessionId: msg.sessionId,
            sessionTitle: msg.title,
          }));
          callbacksRef.current.onSessionCreated?.(msg.sessionId, msg.title);
          break;

        case 'session_forked':
          forkPendingRef.current = false;
          callbacksRef.current.onSessionForked?.(msg.sessionId, msg.title);
          break;

        case 'session_fork_failed':
          forkPendingRef.current = false;
          // 不写 lastError：那条会被渲染成「本轮对话出错」的错误条并清掉运行态，而分叉
          // 失败与正在进行的对话无关，toast 一下即可。
          console.warn('[AgentPort] session_fork failed:', msg.error);
          toast.error(t('chat.session.forkFailed'));
          break;

        case 'source_anchor_result':
          if (isCurrentSession(msg.sessionId)) setState(prev => ({ ...prev, sourceAnchorResult: msg }));
          break;

        case 'message_delete_result':
          if (!msg.deleted && isCurrentSession(msg.sessionId)) toast.error(t('chat.message.deleteFailed'));
          break;

        case 'session_loaded': {
          if (!isCurrentSession(msg.sessionId)) break;
          setPendingTools(new Map());
          setPendingPermissions(new Map());
          if (msg.session) {
            const loadedPolicy = readApprovalSnapshot(msg.session.approvalPolicy);
            setState(prev => ({
              ...prev,
              sessionId: msg.session!.id,
              approvalPolicy: loadedPolicy ?? prev.approvalPolicy,
              sessionTitle: renamedSinceSubscribeRef.current?.sessionId === msg.session!.id
                ? renamedSinceSubscribeRef.current.title
                : msg.session!.title,
              messages: msg.session!.messages,
              branchInfo: msg.session!.branchInfo ?? {},
              isAgentRunning: false,
              isCompacting: false,
            }));
          }
          callbacksRef.current.onSessionLoaded?.(msg.session);
          break;
        }

        case 'session_list_result':
          sessionListChannel.publishList(msg.sessions);
          break;

        case 'session_deleted':
          sessionListChannel.publishDeleted(msg.sessionIds);
          break;

        case 'session_write_failed':
          // 改名的失败提示放在这条常驻路径上：页头改名时历史面板通常关着，channel 那头
          // 没有订阅者。useSessionList 对 rename 只做列表刷新、不再 toast，避免重复。
          if (msg.op === 'rename') toast.error(t('common.session.renameFailed'));
          sessionListChannel.publishWriteFailed(msg.op, msg.sessionIds, msg.error);
          break;

        case 'session_placement_changed':
          sessionListChannel.publishPlacement(msg.sessionIds, msg.placement);
          break;

        case 'session_renamed':
          // 当前会话被改名（本窗口或别的窗口）：更新页头；同时转给历史面板同步列表项。
          if (isCurrentSession(msg.sessionId)) {
            renamedSinceSubscribeRef.current = { sessionId: msg.sessionId, title: msg.title };
            setState(prev => ({ ...prev, sessionTitle: msg.title }));
          }
          sessionListChannel.publishRenamed(msg.sessionId, msg.title);
          break;

        case 'session_list_error':
          sessionListChannel.publishError(msg.error);
          break;

        case 'turn_bookmark_result':
          sessionListChannel.publishTurnBookmarkResult(msg.requestId, msg.error);
          break;

        case 'error':
          if (msg.sessionId && !isCurrentSession(msg.sessionId)) break;
          console.error('[AgentPort] Error:', msg.error);
          // 排队 / 插话失败时那一轮还在跑：不动运行态。错误条只在空闲时显示，改用 toast
          if (msg.runContinues) {
            toast.error(msg.error);
            break;
          }
          setState(prev => ({ ...prev, isAgentRunning: false, isCompacting: false, lastError: msg.error }));
          break;

        case 'queue_updated':
          if (!isCurrentSession(msg.sessionId)) break;
          setState(prev => ({ ...prev, queue: msg.queue, queuePaused: msg.paused }));
          break;

        case 'queue_taken': {
          const request = takeRequestsRef.current.get(msg.id);
          takeRequestsRef.current.delete(msg.id);
          request?.resolve(msg.prompt ? { status: 'taken', prompt: msg.prompt } : { status: 'gone' });
          break;
        }

        case 'recorder_status':
          recorderChannel.publishStatus({
            isRecording: msg.isRecording,
            startedAt: msg.startedAt,
            eventCount: msg.eventCount,
            truncated: msg.truncated,
            initiatorInstanceId: msg.initiatorInstanceId,
            activeWindowId: msg.activeWindowId,
            networkState: msg.networkState,
            networkCount: msg.networkCount,
          });
          break;

        case 'recorder_session':
          recorderChannel.publishSession(msg.session);
          break;

        case 'recorder_start_rejected':
          recorderChannel.publishRejection({ reason: msg.reason });
          break;

        case 'mcp_resource_result':
          mcpAppResourceChannel.handleResult(msg);
          break;
      }
    };

    function scheduleRetry() {
      if (unmounted) return;
      const delay = Math.min(BASE_DELAY * 2 ** retryCount, MAX_RETRY_DELAY);
      retryCount++;
      if (retryCount === 5) {
        setState(prev => ({
          ...prev,
          lastError: t('chat.session.reconnecting'),
        }));
      }
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    }

    scheduleRetryRef.current = scheduleRetry;

    function settleTakeWaiters() {
      const requests = Array.from(takeRequestsRef.current.values());
      takeRequestsRef.current.clear();
      for (const request of requests) request.resolve({ status: 'unavailable' });
    }

    function connect() {
      if (unmounted) return;
      const sessionToRestore = sessionIdRef.current;

      let port: chrome.runtime.Port;
      try {
        port = chrome.runtime.connect({ name: CLIENT_PORT });
      } catch {
        scheduleRetry();
        return;
      }
      portRef.current = port;
      // Expose to the recorder channel so useRecorder can post start/stop.
      recorderChannel.setPort(port);
      // Expose to the MCP App resource channel so useMCPAppResource can
      // fetch `ui://` HTML for inline iframe rendering.
      mcpAppResourceChannel.setPort(port);

      port.onMessage.addListener(message => {
        if (port === portRef.current) handleMessage(message);
      });

      let disconnected = false;
      const handleDisconnect = () => {
        if (unmounted) return;
        if (disconnected) return;
        disconnected = true;
        if (portRef.current === port) {
          portRef.current = null;
          recorderChannel.setPort(null);
          mcpAppResourceChannel.setPort(null);
          sessionListChannel.setPort(null);
          publishTasks([]);
          // 在途分叉的回包随端口一起丢了，别让标记把后续分叉永久卡死。
          forkPendingRef.current = false;
          resetFollowUp();
          settleTakeWaiters();
          settleShellUndoWaiters();
          if (settlePromptAcks()) toast.error(t('chat.session.promptUnconfirmed'));
          approvalWriteRef.current = null;
          setState(prev => ({ ...prev, connected: false, approvalPolicySaving: false }));
        }
        scheduleRetry();
      };
      port.onDisconnect.addListener(handleDisconnect);

      // Tell the background which sidepanel/tab instance this port belongs
      // to so the recorder can gate stop() and detect initiator-disconnect.
      // Sent synchronously — the instance id is generated at module load
      // and doesn't require an async Chrome API — so the BG sees the hello
      // before any other message we might post on this port.
      try {
        port.postMessage({
          type: 'hello',
          instanceId: myInstanceId,
        } satisfies ClientMessage);
        if (sessionToRestore) {
          approvalSnapshotRef.current = 'pending';
          port.postMessage({ type: 'subscribe', sessionId: sessionToRestore } satisfies ClientMessage);
        }
        // 会话列表通道：交出端口后 HistoryPanel 才能拉列表 / 删除，不必自己开端口。
        // 必须放在 hello 之后——它是三个 channel 里唯一会在 setPort 时同步发消息的
        // （断线重连且面板正开着时会补拉一次列表），先挂上就会抢在 hello 前面。
        sessionListChannel.setPort(port);
      } catch {
        handleDisconnect();
      }
    }

    connect();

    return () => {
      unmounted = true;
      if (retryTimer) clearTimeout(retryTimer);
      scheduleRetryRef.current = null;
      const waiters = Array.from(connectedWaitersRef.current);
      connectedWaitersRef.current.clear();
      for (const resolve of waiters) resolve(false);
      resetFollowUp();
      settleTakeWaiters();
      settleShellUndoWaiters({ ok: false, reason: 'cancelled' });
      settlePromptAcks();
      portRef.current?.disconnect();
      portRef.current = null;
      recorderChannel.setPort(null);
      mcpAppResourceChannel.setPort(null);
      sessionListChannel.setPort(null);
      publishTasks([]);
    };
  }, [settlePromptAcks, resetFollowUp, settleShellUndoWaiters]);

  // ─── Actions ───

  const postMessage = useCallback((msg: ClientMessage) => {
    portRef.current?.postMessage(msg);
  }, []);

  const consumeFollowUp = useCallback((sessionId: string, sourceEntryId: string, action: 'accept' | 'dismiss') => {
    const port = portRef.current;
    if (!port || sessionIdRef.current !== sessionId || followUpRequest.current) return Promise.resolve(false);
    const requestId = crypto.randomUUID();
    return new Promise<boolean>(resolve => {
      followUpRequest.current = { requestId, sessionId, sourceEntryId, resolve };
      try {
        port.postMessage({ type: 'consume_follow_up_suggestion', sessionId, sourceEntryId, action, requestId } satisfies ClientMessage);
      } catch {
        resetFollowUp();
      }
    });
  }, [resetFollowUp]);

  const waitForConnected = useCallback((timeoutMs: number): Promise<boolean> => {
    if (portRef.current) return Promise.resolve(true);

    return new Promise((resolve) => {
      let settled = false;
      const finish = (connected: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        connectedWaitersRef.current.delete(finish);
        resolve(connected && !!portRef.current);
      };
      const timeout = setTimeout(() => finish(false), timeoutMs);
      connectedWaitersRef.current.add(finish);
    });
  }, []);

  const dispatchPrompt = useCallback((
    text: string,
    attachments: Attachment[] | undefined,
    expectedSessionId: string | null,
    turn?: TurnSettings,
    slashPrompts?: SlashPrompt[],
    delivery?: FollowUpDelivery,
    selectedSkills?: SelectedSkill[],
    requestId?: string,
    sessionIdHint?: string,
    composerDisplay?: ComposerDisplay,
  ): boolean => {
    if (sessionIdRef.current !== expectedSessionId || approvalWriteRef.current) return false;

    const port = portRef.current;
    if (!port) return false;

    const existingSessionId = sessionIdRef.current;
    const sessionId = existingSessionId ?? sessionIdHint ?? crypto.randomUUID();

    try {
      port.postMessage({ type: 'prompt', sessionId, text, attachments, slashPrompts, selectedSkills, composerDisplay, requestId, delivery, model: turn?.model, actionModel: turn?.actionModel, thinkingLevel: turn?.thinkingLevel, approvalPolicy: turn?.approvalPolicy });
    } catch {
      if (portRef.current === port) {
        // The current post threw synchronously. Its caller will retry it;
        // earlier requests cannot receive an acknowledgement on this port.
        if (requestId) {
          promptAcksRef.current.get(requestId)?.(false);
          promptAcksRef.current.delete(requestId);
        }
        if (settlePromptAcks()) toast.error(t('chat.session.promptUnconfirmed'));
        resetFollowUp();
        settleShellUndoWaiters();
        portRef.current = null;
        recorderChannel.setPort(null);
        mcpAppResourceChannel.setPort(null);
        sessionListChannel.setPort(null);
        publishTasks([]);
        setState(prev => ({ ...prev, connected: false }));
        scheduleRetryRef.current?.();
      }
      return false;
    }

    // 真正投递成功后再写入新 sessionId，避免重连等待期间订阅一个尚未创建的会话。
    if (!existingSessionId) {
      sessionIdRef.current = sessionId;
    }

    // 排队 / 插话：消息进后台队列，以 queue_updated 显示在输入框上方；真正进转录时才出现在
    // 对话里，所以这里不加乐观气泡、也不动运行态
    if (delivery || requestId) return true;

    // Optimistically add user message to local state for immediate UI feedback
    setState(prev => {
      // 乐观消息按后台那套信封的形状拼，与广播回来的真消息逐字节同形——两者解析结果
      // 一致，切换时不会跳变。
      //
      // 请求块**无条件**包：不包的话这条消息是「裸文本」，用户自己打的字里若出现字面量
      // `<user-request>`，乐观态与广播态会解析出不同的结果。提示词块则在带了提示词时才包，
      // 否则只挂了提示词、没打字的那一轮会渲染成彻底空白（连气泡都没有），像消息发丢了。
      const request = wrapUserRequest(text.trim() || (selectedSkills?.length ? SELECTED_SKILLS_ONLY_REQUEST : ''));
      const optimisticText = [attachments?.length ? buildTextPrefix(attachments) : '', (slashPrompts ?? []).map((p) => buildSlashPromptBlock(p)).join('\n\n'), selectedSkills?.length ? buildSelectedSkillNamesBlock(selectedSkills) : '', request].filter(Boolean).join('\n\n');
      const content: any[] = [{ type: 'text' as const, text: wrapComposerDisplay(composerDisplay) + optimisticText }];
      // Include image attachments in optimistic message for preview
      if (attachments) {
        for (const att of attachments) {
          if (att.type === 'image') {
            content.push({ type: 'image', data: att.data, mimeType: att.mimeType });
          }
        }
      }
      const userMsg = { role: 'user' as const, content, timestamp: Date.now() };
      return {
        ...prev,
        messages: [...prev.messages, userMsg as any],
        isAgentRunning: true,
        isCompacting: false,
        lastError: null,
      };
    });
    return true;
  }, [settlePromptAcks, resetFollowUp, settleShellUndoWaiters]);

  const send = useCallback(async (
    text: string,
    attachments?: Attachment[],
    expectedSessionId: string | null = sessionIdRef.current,
    turn?: TurnSettings,
    slashPrompts?: SlashPrompt[],
    delivery?: FollowUpDelivery,
    selectedSkills?: SelectedSkill[],
    composerDisplay?: ComposerDisplay,
    requireAck?: boolean,
  ): Promise<PromptDispatchResult> => {
    if (approvalWriteRef.current) return { status: 'notDispatched', reason: 'unavailable' };
    if (turn?.approvalPolicy !== undefined) turn = { ...turn, approvalPolicy: confirmedApprovalPolicy.current };
    const trimmed = text.trim();
    // 挂了斜杠提示词时空文本也算有内容——提示词本身就是这一轮的请求（issue #53）。
    if (!trimmed && !slashPrompts?.length && !selectedSkills?.length && !attachments?.length) return { status: 'notDispatched', reason: 'empty' };

    const hasFolder = attachments?.some((attachment) => attachment.type === 'folder');
    if (hasFolder && new Blob([JSON.stringify({ text: trimmed, attachments, turn, slashPrompts, selectedSkills, composerDisplay })]).size > 60 * 1024 * 1024) {
      toast.error(t('chat.composer.folderMessageTooLarge'));
      return { status: 'notDispatched', reason: 'unavailable' };
    }
    const startedSessionId = expectedSessionId;
    const requestId = hasFolder || selectedSkills?.length || requireAck || findTabReferences(trimmed).length ? crypto.randomUUID() : undefined;
    const pendingSessionId = startedSessionId ?? (requestId ? crypto.randomUUID() : undefined);
    const waitForAck = (): Promise<PromptDispatchResult> => {
      if (!requestId) return Promise.resolve({ status: 'dispatched', sessionId: startedSessionId });
      return new Promise((resolve) => {
        const finish = (accepted: boolean, tabFailure?: { ids: string[]; reason: string }) => {
          clearTimeout(timeout);
          if (!accepted && startedSessionId === null && sessionIdRef.current === pendingSessionId
            && announcedSessionIdRef.current !== pendingSessionId) sessionIdRef.current = null;
          resolve(accepted ? { status: 'dispatched', sessionId: pendingSessionId ?? startedSessionId } : { status: 'notDispatched', reason: 'unavailable', tabFailure });
        };
        const timeout = setTimeout(() => {
          promptAcksRef.current.delete(requestId);
          finish(false);
          toast.error(t('chat.session.promptUnconfirmed'));
        }, 5 * 60_000);
        promptAcksRef.current.set(requestId, finish);
      });
    };
    let ack = waitForAck();
    if (dispatchPrompt(trimmed, attachments, startedSessionId, turn, slashPrompts, delivery, selectedSkills, requestId, pendingSessionId, composerDisplay)) return ack;
    if (requestId) {
      promptAcksRef.current.get(requestId)?.(false);
      promptAcksRef.current.delete(requestId);
    }

    const connected = await waitForConnected(PROMPT_RECONNECT_TIMEOUT_MS);
    if (!connected || sessionIdRef.current !== startedSessionId) {
      if (sessionIdRef.current === startedSessionId) {
        setState(prev => ({ ...prev, lastError: t('chat.session.notConnected') }));
      }
      return { status: 'notDispatched', reason: 'unavailable' };
    }

    ack = waitForAck();
    if (dispatchPrompt(trimmed, attachments, startedSessionId, turn, slashPrompts, delivery, selectedSkills, requestId, pendingSessionId, composerDisplay)) return ack;
    if (requestId) {
      promptAcksRef.current.get(requestId)?.(false);
      promptAcksRef.current.delete(requestId);
    }

    setState(prev => ({ ...prev, lastError: t('chat.session.notConnected') }));
    return { status: 'notDispatched', reason: 'unavailable' };
  }, [dispatchPrompt, waitForConnected]);

  const cancel = useCallback(() => {
    const sessionId = sessionIdRef.current;
    if (!sessionId) return;
    void (async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!await waitForConnected(3000)) break;
        try {
          const port = portRef.current;
          if (!port) continue;
          port.postMessage({ type: 'cancel', sessionId });
          return;
        } catch {
          // The port can disconnect between connection and post.
        }
      }
      if (sessionId === sessionIdRef.current) setState((prev) => ({ ...prev, lastError: t('chat.session.notConnected') }));
    })();
  }, [waitForConnected]);

  // ─── 排队消息（issue #96）：都以后台广播的 queue_updated 收敛，不做乐观更新 ───

  const moveQueued = useCallback((sessionId: string, move: QueueMove) => {
    if (sessionId === sessionIdRef.current) postMessage({ type: 'queue_move', sessionId, move });
  }, [postMessage]);

  const removeQueued = useCallback((id: string) => {
    const sessionId = sessionIdRef.current;
    if (sessionId) postMessage({ type: 'queue_remove', sessionId, id });
  }, [postMessage]);

  const sendQueuedNow = useCallback((id: string) => {
    const sessionId = sessionIdRef.current;
    if (sessionId) postMessage({ type: 'queue_send_now', sessionId, id });
  }, [postMessage]);

  /** 取回一条排队消息的完整内容去编辑（后台同时把它移出队列）。 */
  const takeQueued = useCallback((id: string): Promise<QueueTakeResult> => {
    const inFlight = takeRequestsRef.current.get(id);
    if (inFlight) return inFlight.promise;
    const sessionId = sessionIdRef.current;
    if (!sessionId || !portRef.current) return Promise.resolve({ status: 'unavailable' });
    let resolve!: (result: QueueTakeResult) => void;
    const promise = new Promise<QueueTakeResult>((r) => { resolve = r; });
    takeRequestsRef.current.set(id, { promise, resolve });
    postMessage({ type: 'queue_take', sessionId, id });
    return promise;
  }, [postMessage]);

  /** 编辑一条已发送的 user 消息并从该点重新生成（issue #44）。乐观更新：本地按
   *  entryId 截断到该消息之前、放入换好文案的 user 气泡（复用后台同款
   *  replaceUserText，附件徽标不闪），随后的权威广播完成收敛。 */
  const editMessage = useCallback((entryId: string, { text, composerDisplay }: MessageEdit, turn?: TurnSettings) => {
    const sessionId = sessionIdRef.current;
    if (!sessionId || approvalWriteRef.current) return;
    if (!portRef.current) {
      setState(prev => ({ ...prev, lastError: t('chat.session.notConnected') }));
      return;
    }
    setState(prev => {
      const index = prev.messages.findIndex(m => m.entryId === entryId);
      if (index < 0) return prev;
      // 剥掉旧 entryId：编辑产生的是尚未落树的新消息，保留旧 id 会与后台
      // 广播帧的「未提交消息无 id」约定冲突
      const { entryId: _stale, ...edited } = {
        ...replaceUserText(prev.messages[index] as Message, text, composerDisplay),
        timestamp: Date.now(),
      } as BroadcastMessage;
      return {
        ...prev,
        messages: [...prev.messages.slice(0, index), edited],
        isAgentRunning: true,
        isCompacting: false,
        lastError: null,
      };
    });
    postMessage({ type: 'edit_message', sessionId, entryId, text, composerDisplay, model: turn?.model, thinkingLevel: turn?.thinkingLevel, approvalPolicy: turn?.approvalPolicy === undefined ? undefined : confirmedApprovalPolicy.current });
  }, [postMessage]);

  /** 切换到分支点上的另一个兄弟版本。后台 moveLane + 重投影后以 session_state
   *  （带 branchInfo）广播回来，本地不做乐观切换（树在后台，无从预知目标分支内容）。 */
  const switchBranch = useCallback((targetEntryId: string) => {
    const sessionId = sessionIdRef.current;
    if (!sessionId) return;
    if (!portRef.current) {
      setState(prev => ({ ...prev, lastError: t('chat.session.notConnected') }));
      return;
    }
    resetFollowUp();
    postMessage({ type: 'switch_branch', sessionId, targetEntryId });
  }, [postMessage, resetFollowUp]);

  const revealSource = useCallback((sessionId: string, anchors: string[], requestId: number) => {
    if (!portRef.current || sessionIdRef.current !== sessionId) return false;
    try {
      postMessage({ type: 'reveal_source', sessionId, anchors, requestId });
      return true;
    } catch {
      return false;
    }
  }, [postMessage]);

  const deleteMessage = useCallback((sessionId: string, entryId: string) => {
    if (sessionIdRef.current !== sessionId) return;
    try {
      if (!portRef.current) throw new Error('Agent port disconnected');
      postMessage({ type: 'delete_message', sessionId, entryId });
    } catch {
      toast.error(t('chat.message.deleteFailed'));
    }
  }, [postMessage]);

  /** 手动压缩当前会话的上下文（`/compact`、80% 提醒卡片、报告卡片重压与占用环「立即压缩」共用同一入口）。 */
  const compact = useCallback((options?: { strategy?: CompactionStrategy; focus?: string; explicit?: boolean; recompactEntryId?: string }) => {
    const sessionId = sessionIdRef.current;
    if (!sessionId) return;
    if (!portRef.current) {
      setState(prev => ({ ...prev, lastError: t('chat.session.notConnected') }));
      return;
    }
    // 清掉上一次的错误条，免得它和这次压缩的结果混在一起
    setState(prev => (prev.lastError === null ? prev : { ...prev, lastError: null }));
    postMessage({
      type: 'compact',
      sessionId,
      ...(options?.strategy ? { strategy: options.strategy } : {}),
      ...(options?.focus ? { focus: options.focus } : {}),
      ...(options?.explicit !== undefined ? { explicit: options.explicit } : {}),
      ...(options?.recompactEntryId ? { recompactEntryId: options.recompactEntryId } : {}),
    });
  }, [postMessage]);

  /** 清空当前会话的全部消息与模型上下文（`/clear` 系统命令）。 */
  const clearSession = useCallback(() => {
    const sessionId = sessionIdRef.current;
    if (!sessionId) return;
    if (!portRef.current) {
      setState(prev => ({ ...prev, lastError: t('chat.session.notConnected') }));
      return;
    }
    setState(prev => (prev.lastError === null ? prev : { ...prev, lastError: null }));
    postMessage({ type: 'clear_session', sessionId });
  }, [postMessage]);

  /** 暂缓当前会话的 80% 主动压缩提醒（点「暂不压缩」）。 */
  const dismissCompactionPrompt = useCallback(() => {
    const sessionId = sessionIdRef.current;
    if (!sessionId || !portRef.current) return;
    setState(prev => (
      prev.contextUsage?.promptRecommended
        ? { ...prev, contextUsage: { ...prev.contextUsage, promptRecommended: false } }
        : prev
    ));
    postMessage({ type: 'dismiss_compaction_prompt', sessionId });
  }, [postMessage]);

  /** 从当前会话的某条 assistant 消息处分叉出新会话（issue #60）。无乐观状态：新会话
   *  在后台建好后以 `session_forked` 回来，由 onSessionForked 跳转。同一时刻只允许一个
   *  分叉在途（见 forkPendingRef）。 */
  const forkSession = useCallback((entryId: string) => {
    const sessionId = sessionIdRef.current;
    if (!sessionId) return;
    if (!portRef.current) {
      toast.error(t('chat.session.notConnected'));
      return;
    }
    if (forkPendingRef.current) return;
    forkPendingRef.current = true;
    try {
      postMessage({ type: 'session_fork', sessionId, entryId });
    } catch (err) {
      // 端口已死（SW 重启 / 断连）：这次没发出去，标记必须收回，重连由 onDisconnect 驱动。
      forkPendingRef.current = false;
      console.warn('[AgentPort] session_fork post failed:', err);
      toast.error(t('chat.session.notConnected'));
    }
  }, [postMessage]);

  const retry = useCallback((
    turn?: TurnSettings,
    entryId?: string,
  ) => {
    const sessionId = sessionIdRef.current;
    if (!sessionId || approvalWriteRef.current) return;
    if (!portRef.current) {
      setState(prev => ({ ...prev, lastError: t('chat.session.notConnected') }));
      return;
    }
    // Optimistic update: locally apply the SAME truncation the background
    // will perform (drop everything after the last user message) and flip
    // `isAgentRunning` to true. Three effects, all immediate:
    //
    //   1. The errored / unwanted assistant bubble disappears right away —
    //      no waiting for the BG round-trip's `session_state` broadcast,
    //      which used to leave the streaming cursor stranded at the end
    //      of the old bubble for ~100–300ms.
    //   2. Retry button hides instantly so a double-click in this window
    //      can't fire a second IPC.
    //   3. Prior `lastError` clears.
    //
    // Multi-window safety: every subscribed window receives the BG's
    // authoritative `session_state` later; this window's local state
    // converges to that broadcast without flicker because the shared
    // `truncateForRetry` helper guarantees we computed the same array.
    // Defensive bail: if there's somehow no user message to retry from,
    // skip the optimistic step and let the background's own no-op path
    // surface the issue (matches BG's defensive throw).
    setState(prev => {
      // 指定轮重试：截到目标 user 消息（含）；缺省沿用最后一轮语义
      const truncated = entryId
        ? (() => {
            const index = prev.messages.findIndex(m => m.entryId === entryId);
            return index >= 0 ? prev.messages.slice(0, index + 1) : null;
          })()
        : truncateForRetry(prev.messages);
      return {
        ...prev,
        messages: truncated ?? prev.messages,
        isAgentRunning: true,
        isCompacting: false,
        lastError: null,
      };
    });
    postMessage({ type: 'retry', sessionId, entryId, model: turn?.model, thinkingLevel: turn?.thinkingLevel, approvalPolicy: turn?.approvalPolicy === undefined ? undefined : confirmedApprovalPolicy.current });
  }, [postMessage]);

  const setApprovalPolicy = useCallback((approvalPolicy: ApprovalPolicy, expectedSessionId: string | null) => {
    if (sessionIdRef.current !== expectedSessionId || approvalWriteRef.current) return;
    if (expectedSessionId === null) {
      rememberApprovalPolicy(approvalPolicy);
      confirmedApprovalPolicy.current = approvalPolicy;
      setState(prev => ({ ...prev, approvalPolicy }));
      return;
    }
    const port = portRef.current;
    if (!port) {
      toast.error(t('chat.session.notConnected'));
      return;
    }
    const requestId = crypto.randomUUID();
    approvalWriteRef.current = requestId;
    setState(prev => ({ ...prev, approvalPolicySaving: true }));
    try {
      port.postMessage({ type: 'set_approval_policy', sessionId: expectedSessionId, approvalPolicy, requestId } satisfies ClientMessage);
    } catch {
      approvalWriteRef.current = null;
      setState(prev => ({ ...prev, approvalPolicySaving: false }));
      toast.error(t('chat.session.notConnected'));
    }
  }, []);

  const subscribe = useCallback((sessionId: string) => {
    const isSessionChange = sessionIdRef.current !== sessionId;
    if (isSessionChange) {
      resetFollowUp();
      settleShellUndoWaiters({ ok: false, reason: 'cancelled' });
      approvalWriteRef.current = null;
      confirmedApprovalPolicy.current = 'ask';
      setPendingTools(new Map());
      setPendingPermissions(new Map());
    }
    sessionIdRef.current = sessionId;
    renamedSinceSubscribeRef.current = null;
    approvalSnapshotRef.current = 'pending';
    setState(prev => isSessionChange
      ? {
          ...prev,
          messages: [],
          branchInfo: {},
          isAgentRunning: false,
          isCompacting: false,
          sessionTitle: '',
          approvalPolicy: 'ask',
          approvalPolicySaving: false,
          lastError: null,
          // 不清的话切过去的一瞬间会显示上一个会话的占用，等后台补帧才纠正。
          contextUsage: null,
          queue: [],
          queuePaused: false,
        }
      : { ...prev, sessionId });
    postMessage({ type: 'subscribe', sessionId });
  }, [postMessage, resetFollowUp, settleShellUndoWaiters]);

  const unsubscribe = useCallback(() => {
    resetFollowUp();
    settleShellUndoWaiters({ ok: false, reason: 'cancelled' });
    sessionIdRef.current = null;
    approvalSnapshotRef.current = null;
    approvalWriteRef.current = null;
    const policy = newChatApprovalPolicy();
    confirmedApprovalPolicy.current = policy;
    setState(prev => ({
      messages: [],
      branchInfo: {},
      isAgentRunning: false,
      isCompacting: false,
      sessionId: null,
      sessionTitle: '',
      approvalPolicy: policy,
      approvalPolicySaving: false,
      connected: prev.connected,
      lastError: null,
      contextUsage: null,
      queue: [],
      queuePaused: false,
    }));
    setPendingTools(new Map());
    setPendingPermissions(new Map());
    postMessage({ type: 'unsubscribe' });
  }, [postMessage, resetFollowUp, settleShellUndoWaiters]);

  const resolveTool = useCallback((toolName: string, response: any) => {
    const sessionId = sessionIdRef.current;
    if (sessionId) {
      postMessage({ type: 'resolve_tool', sessionId, toolName, response });
      setPendingTools(prev => {
        const next = new Map(prev);
        next.delete(toolName);
        return next;
      });
    }
  }, [postMessage]);

  const cancelTool = useCallback((toolName: string) => {
    const sessionId = sessionIdRef.current;
    if (sessionId) {
      postMessage({ type: 'cancel_tool', sessionId, toolName });
      setPendingTools(prev => {
        const next = new Map(prev);
        next.delete(toolName);
        return next;
      });
    }
  }, [postMessage]);

  // Answer a tool's pre-execution permission prompt. We do NOT optimistically
  // clear `pendingPermissions` here: the BG resolves the bridge, writes the
  // decision back onto the permissionRequest message, and re-broadcasts a
  // single `session_state` carrying both the decided message AND an empty
  // pendingPermissions — so the card transitions answerable→decided in one
  // atomic update. Clearing locally first would momentarily leave the message
  // as `pending` with no live entry, which `PermissionRequestBlock` would
  // render as the "expired" state — a misleading flash on a valid click.
  const resolvePermission = useCallback(
    (toolCallId: string, decision: 'once' | 'always' | 'denied', requestId?: string) => {
      const sessionId = sessionIdRef.current;
      if (sessionId) {
        postMessage({ type: 'resolve_permission', sessionId, toolCallId, decision, requestId });
      }
    },
    [postMessage],
  );

  const undoShellCheckpoint = useCallback(
    (checkpointId: string, force = false): Promise<ShellUndoResult> => {
      const sessionId = sessionIdRef.current;
      if (!sessionId || !checkpointId) {
        return Promise.resolve({ ok: false, reason: 'not_found' });
      }
      const existing = shellUndoRequestsRef.current.get(checkpointId);
      if (existing && existing.sessionId === sessionId) {
        return existing.promise;
      }
      const port = portRef.current;
      if (!port) {
        return Promise.resolve({ ok: false, reason: 'error', error: t('chat.session.notConnected') });
      }
      const requestId = crypto.randomUUID();
      let resolve!: (result: ShellUndoResult) => void;
      const promise = new Promise<ShellUndoResult>((r) => { resolve = r; });
      shellUndoRequestsRef.current.set(checkpointId, { sessionId, requestId, promise, resolve });
      try {
        port.postMessage({
          type: 'shell_undo',
          sessionId,
          checkpointId,
          requestId,
          ...(force ? { force: true } : {}),
        } satisfies ClientMessage);
      } catch {
        shellUndoRequestsRef.current.delete(checkpointId);
        return Promise.resolve({ ok: false, reason: 'error', error: t('chat.session.notConnected') });
      }
      return promise;
    },
    [],
  );

  const selectConversationPage = useCallback((sessionId: string | null | undefined, page: { url: string; title: string; tabId: number }, reboundFrom?: number) => {
    if (sessionId && sessionId === sessionIdRef.current) postMessage({ type: 'conversation_page_selected', sessionId, url: page.url, title: page.title, tabId: page.tabId, reboundFrom });
  }, [postMessage]);

  return {
    consumeFollowUp,
    selectConversationPage,
    state,
    pendingTools,
    pendingPermissions,
    send,
    cancel,
    removeQueued,
    moveQueued,
    takeQueued,
    sendQueuedNow,
    retry,
    editMessage,
    switchBranch,
    revealSource,
    deleteMessage,
    compact,
    clearSession,
    dismissCompactionPrompt,
    forkSession,
    subscribe,
    unsubscribe,
    resolveTool,
    cancelTool,
    resolvePermission,
    undoShellCheckpoint,
    setApprovalPolicy,
  };
}
