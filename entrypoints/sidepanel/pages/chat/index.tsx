import type { TaskRun } from '@/lib/tasks/types';
import type { ComposerDisplay, MessageEdit } from '@/lib/agent/composer-display';
import { useEffect, useState, useCallback, useMemo, useRef, useLayoutEffect, type ReactElement, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { ArrowDown, Paperclip } from 'lucide-react';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Button } from '@/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { ChatInput, type ChatInputHandle } from '@/components/chat/ChatInput';
import { TurnNavigation } from '@/components/chat/TurnNavigation';
import { useTurnBookmarks } from '@/hooks/useTurnBookmarks';
import { projectConversationTurns } from '@/lib/agent/conversation-turns';
import { MessageFavoriteDialog, selectableMessageIds } from '@/components/chat/MessageFavoriteDialog';
import { ReplySelectionToolbar } from '@/components/chat/ReplySelectionToolbar';
import { WelcomeScreen } from '@/components/chat/WelcomeScreen';
import {
  UserMessageBubble,
  AgentMessage,
  AgentTextBlock,
  ThinkingBlock,
  CompactionDivider,
  CompactionPlaceholder,
  PermissionRequestBlock,
} from '@/components/chat/Message';
import { ToolCard } from '@/components/chat/ToolCard';
import { ToolCardWithUI } from '@/components/chat/ToolCardWithUI';
import { isMcpAppResult } from '@/lib/tools/mcp-tool';
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  getAssistantText,
  getAssistantCompletionTime,
  getThinkingBlocks,
  getToolCalls,
  findToolResult,
  extractUserText,
} from '@/lib/agent/message-helpers';
import { getToolLabel } from '@/lib/tools/labels';
import { TOOL_DRAFT_TASK, TOOL_RUN_CODE, TOOL_RUN_PYTHON } from '@/lib/tools/names';
import { readFileOutput } from '@/lib/tools/file-output';
import { uiToolRegistry } from '@/lib/tools/ui-registry';
import { isCompactionSummary } from '@/lib/agent/compaction-summary';
import type { ApprovalPolicy } from '@/lib/agent/approval-policy';
import { isPermissionRequest } from '@/lib/agent/tool-permissions';
import { useBackgroundAgent } from '@/hooks/useBackgroundAgent';
import { useStickToBottom } from '@/hooks/useStickToBottom';
import { useFileDropZone, type FileDrop } from '@/hooks/useFileDropZone';
import { PAGE_QUOTE_KEY_PREFIX } from '@/lib/page-actions/types';
import { useStorageItem } from '@/hooks/useStorageItem';
import { lastSelectedModel, lastSelectedThinkingLevel as thinkingLevelStorage, providerCredentials, customProviders, type FollowUpDelivery, type ModelIdentity, type ThinkingLevel } from '@/lib/persistence/storage';
import { hasUsableModel } from '@/lib/providers/usable-models';
import type { Attachment } from '@/lib/agent/attachments';
import type { SlashPrompt } from '@/lib/ai-config/slash-prompt';
import type { SelectedSkill } from '@/lib/ai-config/selected-skills';
import type { SessionSnapshot } from '@/lib/ipc/protocol';
import { t } from '@/lib/i18n';
import { showConfirm } from '@/lib/ui/dialog';

/**
 * 交互式工具（如 ask_user）被用户取消时，结果的 `details` 带 `cancelled: true`。
 * `details` 的类型是 `JsonValue`（pi 1.0 起），读字段前要先收窄成对象。
 */
function isCancelledToolResult(tr: ToolResultMessage): boolean {
  const details = tr.details as { cancelled?: unknown } | null | undefined;
  return typeof details === 'object' && details !== null && Boolean(details.cancelled);
}

// ─── ChatPage ───

export function ChatPage({ taskTranscript, transcriptRun, newChatFocusRequest, onOpenSettings, onNavigateChat, onTitleChange, pageQuoteTabId, onPageQuote, onOpenLibrary, sourceAnchor }: {
  taskTranscript?: boolean;
  transcriptRun?: TaskRun;
  newChatFocusRequest: { id: number; text?: string };
  onOpenSettings?: (section?: string) => void;
  onNavigateChat: (path: string, replace?: boolean) => void;
  onTitleChange?: (title: string) => void;
  pageQuoteTabId?: number;
  onPageQuote?: () => void;
  onOpenLibrary?: (favoriteId: string) => void;
  sourceAnchor?: { sessionId: string; anchors: string[]; requestId: number };
}) {
  const { sessionId: routeSessionId } = useParams<{ sessionId?: string }>();
  const isNewChat = !routeSessionId || routeSessionId === 'new';
  const [localDay, setLocalDay] = useState(() => new Date().setHours(0, 0, 0, 0));
  useEffect(() => {
    let timer: number;
    const updateLocalDay = () => {
      window.clearTimeout(timer);
      const now = new Date();
      setLocalDay(new Date(now).setHours(0, 0, 0, 0));
      timer = window.setTimeout(updateLocalDay, now.setHours(24, 0, 0, 0) - Date.now());
    };
    updateLocalDay();
    document.addEventListener('visibilitychange', updateLocalDay);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', updateLocalDay);
    };
  }, []);

  // 本窗口 / 本对话「当前选中的模型 / 思考档」本地草稿。发送 / 重试时随消息带出作
  // turn；新对话从全局种子 seed、已有会话从会话行（onSessionLoaded）seed。不直连全局
  // storage，以免一个窗口切模型影响另一个。
  const [turnModel, setTurnModel] = useState<ModelIdentity | null>(null);
  const [turnThinking, setTurnThinking] = useState<ThinkingLevel>('medium');

  // 是否存在至少一个可选模型（= 用户至少配好一个 provider）。驱动欢迎页空状态文案：
  // 有 → 显示示例（引导去底部选模型）；无 → 引导去设置。响应式订阅 provider 凭据 /
  // 自定义 provider——用户刚在设置里配好就实时反映，这正是 watch 的正当用途。
  const [creds] = useStorageItem(providerCredentials, {});
  const [customs] = useStorageItem(customProviders, []);
  const canStartChat = useMemo(() => hasUsableModel(creds, customs), [creds, customs]);

  // 新对话：seed 自全局「新对话默认种子」（= 用户上次切到的）。全局种子只是持久化
  // 偏好、不驱动任何实时 UI（真正响应式的是上面的 turn 草稿），故这里直接异步读一次
  // 即可，不用 useStorageItem 订阅——避免 watch 回调的多余重渲染 + 自写触发的 seed
  // 空跑 + 双切闪烁竞态。代价：另一个窗口在新对话里切模型不会实时同步到本窗口的未
  // 动过新对话（WYSIWYG，反而更可预期），种子仍正确写入不丢。
  useEffect(() => {
    if (!isNewChat) return;
    let mounted = true;
    Promise.all([lastSelectedModel.getValue(), thinkingLevelStorage.getValue()]).then(([m, l]) => {
      if (!mounted) return;
      setTurnModel(m);
      setTurnThinking(l ?? 'medium');
    });
    return () => { mounted = false; };
  }, [isNewChat]);

  // 把会话行存的选择 seed 进本地 turn 草稿。provider / model 为空（旧会话 / 旧备份）
  // 时置 null，让发送门禁拦下来提示用户重选。onSessionLoaded（首次加载）与
  // onSessionSettings（重订阅活 agent 走 session_state）共用同一逻辑。
  const seedTurnFromSession = useCallback((provider?: string, model?: string, thinkingLevel?: string) => {
    setTurnModel(provider && model ? { provider, modelId: model } : null);
    setTurnThinking((thinkingLevel as ThinkingLevel) || 'medium');
  }, []);

  // 切模型 / 思考档：更新本地草稿 + 回写全局种子（供下一个新对话用，fire-and-forget）。
  // 不在此落库到会话行——那是发送 / 重试时由 turn 随消息带给后台做的（carry-on-message）。
  const handleModelChange = useCallback((m: ModelIdentity) => {
    setTurnModel(m);
    void lastSelectedModel.setValue(m);
  }, []);
  const handleThinkingChange = useCallback((l: ThinkingLevel) => {
    setTurnThinking(l);
    void thinkingLevelStorage.setValue(l);
  }, []);

  // 句柄：欢迎页示例卡片通过它把 prompt 填入输入框；拖放区通过它交付放下的文件。
  const chatInputRef = useRef<ChatInputHandle>(null);
  const taskInputRef = useRef<ChatInputHandle>(null);
  const inputRef = taskTranscript ? taskInputRef : chatInputRef;
  const selectionRoot = useRef<HTMLDivElement>(null);

  // 整个聊天页（消息区 + 输入框）都是文件拖放区。发送进行中不接收：那一刻的附件马上要被清空。
  const [composerDispatching, setComposerDispatching] = useState(false);
  const handledFocusRequest = useRef(0);
  useEffect(() => {
    if (!isNewChat || composerDispatching || handledFocusRequest.current === newChatFocusRequest.id || !inputRef.current) return;
    handledFocusRequest.current = newChatFocusRequest.id;
    if (newChatFocusRequest.text) inputRef.current?.fill(newChatFocusRequest.text);
    else inputRef.current?.focus();
  }, [isNewChat, composerDispatching, newChatFocusRequest, inputRef]);

  const handledPageQuotes = useRef(new Set<string>());
  useEffect(() => {
    if (composerDispatching) return;
    let cancelled = false;
    let prefix = pageQuoteTabId === undefined ? undefined : PAGE_QUOTE_KEY_PREFIX + 'tab.' + pageQuoteTabId + '.';
    let draining = false;
    let pending = false;
    const consume = async () => {
      if (cancelled || !prefix) return;
      if (draining) { pending = true; return; }
      draining = true;
      try {
        const stored = await chrome.storage.session.get(null);
        if (cancelled) return;
        const keys = Object.keys(stored).filter((key) => key.startsWith(prefix!)).sort();
        let inserted = false;
        for (const key of keys) {
          const text = stored[key];
          if (typeof text !== 'string') continue;
          if (!handledPageQuotes.current.has(key)) {
            if (!inputRef.current?.insertQuote(text)) break;
            handledPageQuotes.current.add(key);
            inserted = true;
          }
        }
        if (inserted) onPageQuote?.();
        const acknowledged = keys.filter((key) => handledPageQuotes.current.has(key));
        if (acknowledged.length) {
          await chrome.storage.session.remove(acknowledged);
          for (const key of acknowledged) handledPageQuotes.current.delete(key);
        }
      } finally {
        draining = false;
        if (pending) { pending = false; run(); }
      }
    };
    const run = () => { void consume().catch((err) => console.warn('[page-quotes] delivery failed:', err)); };
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'session' && prefix && Object.keys(changes).some((key) => key.startsWith(prefix!))) run();
    };
    chrome.storage.onChanged.addListener(onChanged);
    if (prefix) run();
    else {
      void chrome.windows.getCurrent().then(({ id }) => {
        if (cancelled || id === undefined) return;
        prefix = PAGE_QUOTE_KEY_PREFIX + id + '.';
        run();
      }).catch((err) => console.warn('[page-quotes] window lookup failed:', err));
    }
    return () => {
      cancelled = true;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, [composerDispatching, inputRef, onPageQuote, pageQuoteTabId, routeSessionId]);
  const handleFileDrop = useCallback(({ files, folders, imageUrls, unreadableImage }: FileDrop) => {
    inputRef.current?.addFiles(files, folders);
    inputRef.current?.addWebImages(imageUrls, unreadableImage);
  }, [inputRef]);
  const fileDrop = useFileDropZone({ enabled: !composerDispatching, onDrop: handleFileDrop });

  // ─── Agent port (all agent/session logic via background) ───
  const {
    state,
    pendingTools,
    pendingPermissions,
    send,
    cancel,
    removeQueued,
    takeQueued,
    sendQueuedNow,
    retry,
    editMessage,
    switchBranch,
    revealSource,
    deleteMessage,
    compact,
    forkSession,
    subscribe: portSubscribe,
    unsubscribe: portUnsubscribe,
    resolveTool,
    resolvePermission,
    setApprovalPolicy,
  } = useBackgroundAgent({
    onSessionCreated: useCallback((sessionId: string, title: string) => {
      onTitleChange?.(title);
      onNavigateChat(`/chat/${sessionId}`, true);
    }, [onNavigateChat, onTitleChange]),
    onSessionLoaded: useCallback((session: SessionSnapshot | null) => {
      if (!session) {
        if (sourceAnchor?.sessionId === routeSessionId) toast.error(t('vfs.library.sourceMissing'));
        onNavigateChat('/chat/new', true);
        return;
      }
      // 已有会话：本地草稿 seed 自会话行自己存的选择（而非全局）。模型 / provider
      // 为空（旧会话 / 旧备份）时置 null，让发送门禄拦下来提示用户重选。
      seedTurnFromSession(session.provider, session.model, session.thinkingLevel);
    }, [onNavigateChat, routeSessionId, seedTurnFromSession, sourceAnchor?.sessionId]),
    // 重新订阅一个仍有活 agent 的会话时，后台走 session_state（不带完整会话行），
    // 由它单独回传该会话的模型 / 思考档来 seed——与 onSessionLoaded 同样的逻辑。
    onSessionSettings: useCallback((provider: string, model: string, thinkingLevel: string) => {
      seedTurnFromSession(provider, model, thinkingLevel);
    }, [seedTurnFromSession]),
    // 分叉成功（issue #60）：提示来源后进入新会话。不用 replace——浏览器返回要能回到
    // 源会话。新 id 与 activeSessionIdRef 不同，订阅 effect 会对它发普通 subscribe。
    onSessionForked: useCallback((sessionId: string, title: string) => {
      toast.success(t('chat.session.forked', [title]));
      onNavigateChat(`/chat/${sessionId}`);
    }, [onNavigateChat]),
  });

  const { messages, branchInfo, isAgentRunning, isCompacting, sessionId: activeSessionId, sessionTitle, lastError, contextUsage, queue, queuePaused } = state;
  const approvalSessionId = isNewChat ? null : routeSessionId ?? null;
  const approvalSessionReady = approvalSessionId === activeSessionId;
  const approvalPolicy = approvalSessionReady ? state.approvalPolicy : 'ask';
  const handleApprovalPolicyChange = useCallback((policy: ApprovalPolicy) => {
    setApprovalPolicy(policy, approvalSessionId);
  }, [approvalSessionId, setApprovalPolicy]);

  // Mirror activeSessionId into a ref so the subscribe-effect can read the
  // latest value WITHOUT re-running when activeSessionId changes. Putting
  // activeSessionId in the effect's deps would cause an extra run between
  // session_created (which sets state.sessionId) and navigate (which sets
  // routeSessionId) — at that point isNewChat is still true, so the effect
  // would hit portUnsubscribe() and wipe the optimistic user message.
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;

  // 交互卡片出现时暂停流式提示。审批待决期间输入框仍按运行态展示排队和停止。
  const approvalPending = isAgentRunning && pendingPermissions.size > 0;
  const effectiveRunning = isAgentRunning && pendingTools.size === 0 && !approvalPending;

  // Subscribe to existing session or unsubscribe for new chat.
  //
  // Skip the subscribe IPC when the hook already considers this id active
  // (`activeSessionId === routeSessionId`). That's the case right after
  // sending the first message in a new chat: session_created set
  // state.sessionId to the new id, and the BG port's subscribedSession was
  // already pinned by the 'prompt' handler — we're implicitly subscribed.
  // A redundant 'subscribe' here would race with the in-flight
  // getOrCreateAgent: BG would fall through to a DB load of the just-written
  // empty row and reply with session_loaded{messages:[]}, clobbering the
  // optimistic user message and briefly flashing the welcome screen.
  useEffect(() => {
    if (isNewChat) {
      portUnsubscribe();
      return;
    }
    if (routeSessionId && routeSessionId !== activeSessionIdRef.current) {
      portSubscribe(routeSessionId);
    }
  }, [routeSessionId, isNewChat, portSubscribe, portUnsubscribe]);

  // Sync session title to parent
  useEffect(() => {
    onTitleChange?.(sessionTitle);
  }, [sessionTitle, onTitleChange]);

  // Auto-scroll: stick to bottom while content streams, but stop following
  // as soon as the user scrolls up. Resumes when the user scrolls back near
  // the bottom. Driven internally by ResizeObserver, so no `messages`-dep
  // effect needed here.
  const { scrollRef, isAtBottom, scrollToBottom, scrollToHistory } = useStickToBottom();
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [favoriteTarget, setFavoriteTarget] = useState<{ sessionId: string; entryId: string } | null>(null);
  const eligibleFavorites = useMemo(() => selectableMessageIds(messages), [messages]);
  useEffect(() => setFavoriteTarget(null), [routeSessionId]);

  const quoteMessage = (text: string) => inputRef.current?.insertQuote(text);
  const confirmDeleteMessage = async (sessionId: string, entryId: string) => {
    const confirmed = await showConfirm({
      title: t('chat.message.deleteConfirmTitle'),
      description: t('chat.message.deleteConfirmDescription'),
      confirmText: t('common.delete'),
      destructive: true,
    });
    if (confirmed) deleteMessage(sessionId, entryId);
  };
  const taskRunActive = transcriptRun?.status === 'running' || transcriptRun?.status === 'waiting';
  const messageActions = (entryId: string | undefined) => ({
    onFavorite: activeSessionId && entryId && eligibleFavorites.has(entryId)
      ? () => setFavoriteTarget({ sessionId: activeSessionId, entryId }) : undefined,
    onDelete: activeSessionId && entryId && !isAgentRunning && !isCompacting && !taskRunActive
      ? () => void confirmDeleteMessage(activeSessionId, entryId) : undefined,
  });

  const turns = useMemo(() => projectConversationTurns(messages), [messages]);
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
  const { bookmarks, setBookmarked } = useTurnBookmarks(activeSessionId);

  // Force-pin to bottom when switching sessions or opening a fresh chat.
  useEffect(() => {
    scrollToBottom({ force: true });
  }, [activeSessionId, isNewChat, scrollToBottom]);

  const consumedSource = useRef<string | null>(null);
  useEffect(() => {
    if (!sourceAnchor?.anchors.length || sourceAnchor.sessionId !== routeSessionId ||
      sourceAnchor.sessionId !== activeSessionId || !state.connected) return;
    const { sessionId, anchors, requestId } = sourceAnchor;
    const key = `${sessionId}:${requestId}`;
    if (consumedSource.current === key) return;
    const submit = () => revealSource(sessionId, anchors, requestId);
    if (!submit()) {
      const retry = window.setInterval(() => { if (submit()) window.clearInterval(retry); }, 250);
      return () => window.clearInterval(retry);
    }
  }, [activeSessionId, revealSource, routeSessionId, sourceAnchor, state.connected]);

  useEffect(() => {
    const result = state.sourceAnchorResult;
    if (!sourceAnchor || !result || result.requestId !== sourceAnchor.requestId ||
      result.sessionId !== sourceAnchor.sessionId || result.sessionId !== routeSessionId ||
      result.sessionId !== activeSessionId || !state.connected) return;
    const key = `${result.sessionId}:${result.requestId}`;
    if (consumedSource.current === key) return;
    if (result.status === 'busy') {
      if (isAgentRunning) return;
      const timeout = window.setTimeout(() => revealSource(result.sessionId, sourceAnchor.anchors, result.requestId), 250);
      return () => window.clearTimeout(timeout);
    }
    if (result.status === 'missing') {
      consumedSource.current = key;
      toast.info(t('chat.message.sourceMissing'));
      return;
    }
    if (!viewport || !('entryId' in result)) return;
    const target = viewport.querySelector<HTMLElement>(`[data-message-entry-id="${CSS.escape(result.entryId)}"]`);
    consumedSource.current = key;
    if (target) {
      const top = viewport.scrollTop + target.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      scrollToHistory(top - 12);
    }
  }, [activeSessionId, isAgentRunning, messages, revealSource, routeSessionId, scrollToHistory, sourceAnchor,
    state.connected, state.sourceAnchorResult, viewport]);

  // Force-pin when the user sends a new message — sending is an explicit
  // intent to see the latest output.
  const handleSend = useCallback(
    async (
      text: string,
      attachments: Attachment[] | undefined,
      expectedSessionId: string | null,
      slashPrompts: SlashPrompt[] | undefined,
      delivery: FollowUpDelivery | undefined,
      selectedSkills: SelectedSkill[] | undefined,
      composerDisplay?: ComposerDisplay,
    ) => {
      // 切换到已有会话但其会话行尚未加载完（sessionLoading）时拒绝派发：此刻
      // turnModel 还是上一个会话的本地草稿，若此时发送会把旧模型携带给新会话、
      // 污染新会话行。等 onSessionLoaded 把 turnModel 重新 seed 后再放行。
      if (!isNewChat && routeSessionId !== activeSessionId) {
        return { status: 'notDispatched', reason: 'unavailable' } as const;
      }
      const result = await send(text, attachments, expectedSessionId, {
        model: turnModel ?? undefined,
        thinkingLevel: turnThinking,
        approvalPolicy,
      }, slashPrompts, delivery, selectedSkills, composerDisplay);
      // 排队 / 插话的消息此刻还不在对话里，不必拉到底
      if (result.status === 'dispatched' && !delivery) {
        scrollToBottom({ force: true });
      }
      return result;
    },
    [scrollToBottom, send, turnModel, turnThinking, approvalPolicy, isNewChat, routeSessionId, activeSessionId],
  );

  // 重试同样携带本轮选中的模型 / 思考档，支持「换个模型再重试」。`entryId` 指定
  // 要重试的那一轮的 user 消息（历史任意轮）；缺省 = 最后一轮。
  const handleRetry = useCallback((entryId?: string) => {
    retry({ model: turnModel ?? undefined, thinkingLevel: turnThinking, approvalPolicy }, entryId);
  }, [retry, turnModel, turnThinking, approvalPolicy]);

  // 分支切换：目标是分支点上的兄弟 entry（由消息操作区传入）。
  const handleSwitchBranch = useCallback((targetEntryId: string) => {
    switchBranch(targetEntryId);
  }, [switchBranch]);

  // 分叉（issue #60）：从某条已落树的 assistant 回复处另开一条独立会话。
  const handleFork = useCallback((entryId: string) => {
    forkSession(entryId);
  }, [forkSession]);

  // 编辑已发送的 user 消息（issue #44）：以新文案从该消息重新生成，同样携带本轮
  // 选中的模型 / 思考档。发送后强制回底，与 handleSend 一致。
  const handleEdit = useCallback((entryId: string, edit: MessageEdit) => {
    editMessage(entryId, edit, { model: turnModel ?? undefined, thinkingLevel: turnThinking, approvalPolicy });
    scrollToBottom({ force: true });
  }, [editMessage, turnModel, turnThinking, approvalPolicy, scrollToBottom]);

  const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
  // 压缩期间隐藏思考占位符，改由专门的压缩状态条提示，避免两个动效重叠。
  const showWaitingPlaceholder = effectiveRunning && !isCompacting && lastMsg && lastMsg.role === 'user';

  // History of user-typed prompts in this session, oldest first; consumed by
  // ChatInput's ↑/↓ navigation. Strips the <user-request> wrapper added by
  // composeUserMessage so what comes back is exactly what the user typed.
  const userHistory = useMemo(
    () => messages
      .filter((m): m is UserMessage => m.role === 'user')
      .map(extractUserText)
      .filter((s) => s.length > 0),
    [messages],
  );

  // Session loading state: any route/state mismatch means the current
  // message array belongs to a different chat and must not be rendered.
  const sessionLoading = !isNewChat && routeSessionId !== activeSessionId;

  // 查看任务对话时保留原编辑器和模型，避免切换任务模型时清掉草稿图片。
  const ordinaryComposer = useRef<ReactElement | null>(null);
  const lastTranscriptId = useRef<string | undefined>(undefined);
  const composerSessionId = isNewChat ? (activeSessionId === lastTranscriptId.current ? null : activeSessionId) : routeSessionId ?? null;
  const firstUser = messages.findIndex(message => message.role === 'user');
  const firstFollowUp = taskTranscript ? messages.findIndex((message, i) => i > firstUser && message.role === 'user') : -1;
  const composer = <ChatInput
        key={newChatFocusRequest.text ? newChatFocusRequest.id : 'chat'}
        ref={inputRef}
        onSend={handleSend}
        onCancel={cancel}
        isAgentRunning={effectiveRunning || approvalPending}
        approvalPending={approvalPending}
        onOpenSettings={onOpenSettings}
        userHistory={userHistory}
        sessionId={composerSessionId}
        model={turnModel}
        thinkingLevel={turnThinking}
        onModelChange={handleModelChange}
        onThinkingChange={handleThinkingChange}
        approvalPolicy={approvalPolicy}
        onApprovalPolicyChange={handleApprovalPolicyChange}
        approvalPolicyDisabled={!approvalSessionReady || state.approvalPolicySaving || (!isNewChat && !state.connected)}
        contextUsage={contextUsage}
        agentBusy={isAgentRunning}
        onCompact={compact}
        onDispatchingChange={setComposerDispatching}
        queue={queue}
        queuePaused={queuePaused}
        onRemoveQueued={removeQueued}
        onTakeQueued={takeQueued}
        onSendQueuedNow={sendQueuedNow}
      />;
  useLayoutEffect(() => {
    if (taskTranscript) lastTranscriptId.current = routeSessionId;
    else ordinaryComposer.current = composer;
  }, [composer, taskTranscript, routeSessionId]);

  return (
    <div className="relative mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col" {...fileDrop.zoneProps}>
      <div className="turn-navigation-host flex-1 min-h-0 relative flex flex-col">
        {!sessionLoading && (
          <TurnNavigation key={activeSessionId} turns={turns} viewport={viewport}
            bookmarks={bookmarks} setBookmarked={setBookmarked} onNavigate={scrollToHistory} />
        )}
        <ScrollArea className="flex-1 min-h-0" ref={scrollRef} viewportRef={setViewport}>
          <div ref={selectionRoot} className="turn-navigation-transcript @container flex flex-col gap-4 p-5">
            {sessionLoading && (
              <div className="text-center text-sm text-muted-foreground py-12">
                {t('chat.session.loading')}
            </div>
          )}

          {!sessionLoading && messages.map((msg, idx) => {
            const originalTaskTurn = taskTranscript && (firstFollowUp < 0 || idx < firstFollowUp);
            if (isCompactionSummary(msg)) {
              return (
                <div key={`compact-${idx}`} data-message-entry-id={msg.entryId}>
                  <CompactionDivider dropped={msg.dropped} />
                </div>
              );
            }

            if (isPermissionRequest(msg)) {
              // isLive = 后台有活 agent 正等这次授权（按 toolCallId 匹配）。
              // 查不到 → 失效态（如 SW 重启后），卡片置灰且按钮禁用。
              const liveRequest = pendingPermissions.get(msg.toolCallId);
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
                    onResolve={isLive ? (decision) => resolvePermission(msg.toolCallId, decision, msg.requestId) : undefined}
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
              const canEdit = !originalTaskTurn && msg.entryId !== undefined && !isAgentRunning;
              const entryId = msg.entryId;
              const branch = entryId ? branchInfo[entryId] : undefined;
              return (
                <UserMessageBubble
                  key={`user-${entryId ?? idx}`}
                  taskPageUrl={transcriptRun && idx === firstUser ? transcriptRun.pageUrl : undefined}
                  turnStart={idx}
                  entryId={entryId}
                  onQuote={quoteMessage}
                  {...messageActions(entryId)}
                  msg={msg}
                  sessionId={activeSessionId}
                  onEdit={canEdit && entryId ? (edit) => handleEdit(entryId, edit) : undefined}
                  branch={!originalTaskTurn && branch
                    ? {
                      index: branch.index,
                      count: branch.count,
                      disabled: isAgentRunning,
                      onPrev: branch.index > 0
                        ? () => handleSwitchBranch(branch.siblings[branch.index - 1])
                        : undefined,
                      onNext: branch.index < branch.count - 1
                        ? () => handleSwitchBranch(branch.siblings[branch.index + 1])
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
              const turnEnded = !isLast || !isAgentRunning;
              const isTurnClosing =
                turnEnded && assistantMsg.stopReason !== 'toolUse';
              const draft = assistantMsg.stopReason === 'toolUse'
                ? toolCalls.filter(call => call.name === TOOL_DRAFT_TASK)
                  .map(call => findToolResult(messages, call.id))
                  .find(result => result?.details && !result.isError)
                : undefined;
              const draftCompletedAt = draft && (!isAgentRunning || messages.some((m, i) => i > idx && m.role === 'user'))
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
                !originalTaskTurn && isTurnClosing && !isAgentRunning && (isLast || turnUserEntryId !== undefined);
              const onRetry = canRetry
                ? () => handleRetry(isLast ? undefined : turnUserEntryId)
                : undefined;
              // 分叉入口：只在收尾回复上、且消息已落树（有 entryId）时提供。不要求 agent
              // 空闲——fork 不动源树，正在生成的最后一轮本就不是 isTurnClosing。
              // 另外排除消息体里还带 toolCall 的回复（stopReason 为 length / error /
              // aborted 时可能出现）：fork 以该 entry 为叶、不复制其后的 toolResult，
              // 新会话里这些调用会显示成永远 running 的工具卡。
              const forkEntryId = msg.entryId;
              const onFork = !originalTaskTurn && isTurnClosing && toolCalls.length === 0 && forkEntryId !== undefined
                ? () => handleFork(forkEntryId)
                : undefined;
              const branch = msg.entryId ? branchInfo[msg.entryId] : undefined;

              return (
                <AgentMessage
                  key={`asst-${msg.entryId ?? idx}`}
                  isStreaming={isStreaming}
                  entryId={msg.entryId}
                  {...messageActions(msg.entryId)}
                  showHeader={showHeader}
                  meta={meta}
                  copyText={copyText}
                  onRetry={onRetry}
                  onQuote={copyText && !isError && !isAborted ? quoteMessage : undefined}
                  onFork={onFork}
                  branch={!originalTaskTurn && branch
                    ? {
                      index: branch.index,
                      count: branch.count,
                      disabled: isAgentRunning,
                      onPrev: branch.index > 0
                        ? () => handleSwitchBranch(branch.siblings[branch.index - 1])
                        : undefined,
                      onNext: branch.index < branch.count - 1
                        ? () => handleSwitchBranch(branch.siblings[branch.index + 1])
                        : undefined,
                    }
                    : undefined}
                >
                  {thinkingBlocks.map((block, i) => (
                    <ThinkingBlock key={`t-${idx}-${i}`} content={block.thinking} isLive={isStreaming} />
                  ))}
                  {text && <AgentTextBlock content={text} streaming={isStreaming} fileOutputPaths={fileOutputs.get(idx)} />}
                  {isError && (
                    <div className="text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded-lg px-3 py-2 mt-2 whitespace-pre-wrap break-all">
                      {assistantMsg.errorMessage ?? t('chat.session.modelError')}
                    </div>
                  )}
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
                      const pending = pendingTools.get(tc.name);
                      const isPending = !!pending && pending.toolCallId === tc.id;
                      return renderTool(
                        <uiInfo.Component
                          key={`tool-${tc.id}`}
                          toolCallId={tc.id}
                          args={tc.arguments}
                          isPending={isPending}
                          toolResult={toolResult}
                          onResolve={isPending ? (response: any) => resolveTool(tc.name, response) : undefined}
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
                    if (toolResult?.details && isMcpAppResult(toolResult.details)) {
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
                      : (isAborted ? 'cancelled' : 'running');
                    const label = getToolLabel(tc.name, tc.arguments);
                    const argsStr = JSON.stringify(tc.arguments, null, 2);
                    const resultText = toolResult
                      ? toolResult.content
                          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
                          .map(b => b.text)
                          .join('\n') || undefined
                      : undefined;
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
                        outputFilePath={activeSessionId && toolResult
                          ? readFileOutput(toolResult, activeSessionId)
                          : undefined}
                      />
                    );
                  })}
                  {/* Cancelled marker sits after the tool cards, matching the text -> tool card -> cancelled timeline */}
                  {isAborted && (
                    <div className="text-xs text-muted-foreground/80 italic mt-2">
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
          })}

          {transcriptRun?.result && !sessionLoading && !messages.some(message => message.role === 'assistant'
            && (getAssistantText(message).trim() === transcriptRun.result?.trim() || message.errorMessage === transcriptRun.result)) && (
            <section className="rounded-[9px] bg-muted px-3 py-2.5">
              <h3 className="mb-1 text-sm font-semibold">{t(transcriptRun.status === 'failed' ? 'chat.taskRecords.failureReason' : 'chat.taskRecords.outcome')}</h3>
              <p className="chat-font whitespace-pre-wrap [overflow-wrap:anywhere]">{transcriptRun.result}</p>
            </section>
          )}

          {/* Waiting placeholder */}
          {showWaitingPlaceholder && (
            <AgentMessage isStreaming />
          )}

          {/* Compaction in-progress placeholder: normal Cebian Agent shell + grey italic status */}
          {isCompacting && <CompactionPlaceholder />}

          {/* Error display */}
          {lastError && !isAgentRunning && (
            <div className="text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded-lg px-3 py-2">
              {lastError}
            </div>
          )}

          {!taskTranscript && !sessionLoading && messages.length === 0 && !isAgentRunning && (
            <WelcomeScreen
              hasModel={canStartChat}
              onPickExample={(prompt) => inputRef.current?.fill(prompt)}
              onOpenSettings={() => onOpenSettings?.()}
            />
          )}
        </div>
      </ScrollArea>

        {!isAtBottom && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="secondary"
                size="icon"
                aria-label={t('chat.session.scrollToBottom')}
                onClick={() => scrollToBottom({ force: true })}
                className="absolute bottom-3 right-3 size-8 rounded-full shadow-md border border-border/60 bg-background/90 backdrop-blur hover:bg-background"
              >
                <ArrowDown className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t('chat.session.scrollToBottom')}</TooltipContent>
          </Tooltip>
        )}
      </div>

      <div className={taskTranscript ? 'hidden' : 'contents'} inert={taskTranscript}>
        {taskTranscript ? ordinaryComposer.current : composer}
      </div>
      {taskTranscript && !sessionLoading && <div key={`task-composer-${routeSessionId}`} className="contents">{composer}</div>}
      <ReplySelectionToolbar key={routeSessionId} root={selectionRoot} model={turnModel}
        onQuote={(text) => inputRef.current?.insertQuote(text) ?? false} />

      {favoriteTarget && favoriteTarget.sessionId === activeSessionId && !sessionLoading && (
        <MessageFavoriteDialog key={favoriteTarget.entryId}
          sessionId={favoriteTarget.sessionId} sessionTitle={sessionTitle} messages={messages}
          initialEntryId={favoriteTarget.entryId} eligible={eligibleFavorites}
          onClose={() => setFavoriteTarget(current => current === favoriteTarget ? null : current)}
          onOpenLibrary={onOpenLibrary} />
      )}

      {fileDrop.isOver && (
        // 纯视觉提示：pointer-events-none 让拖放事件照常落到下面的区域上
        <div
          aria-hidden
          className="pointer-events-none absolute inset-2 z-50 flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary/60 bg-background/85 text-sm text-primary backdrop-blur-[1px]"
        >
          <Paperclip className="size-5" />
          {t('chat.composer.dropFiles')}
        </div>
      )}
    </div>
  );
}
