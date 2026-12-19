import type { TaskRun } from '@/lib/tasks/types';
import type { ComposerDisplay, MessageEdit } from '@/lib/agent/composer-display';
import { useEffect, useState, useCallback, useMemo, useRef, useLayoutEffect, type ReactElement } from 'react';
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
import { projectFavoriteChoices } from '@/lib/library/message-selection';
import { MessageFavoriteDialog } from '@/components/chat/MessageFavoriteDialog';
import { ReplySelectionToolbar } from '@/components/chat/ReplySelectionToolbar';
import { saveSnippetFavorite } from '@/lib/library/favorites';
import { WelcomeScreen } from '@/components/chat/WelcomeScreen';
import { AgentMessage, CompactionPlaceholder } from '@/components/chat/Message';
import { ConversationMessages } from '@/components/chat/ConversationMessages';
import type { UserMessage } from '@earendil-works/pi-ai';
import { extractUserText, getAssistantText } from '@/lib/agent/message-helpers';
import type { ApprovalPolicy } from '@/lib/agent/approval-policy';
import { useBackgroundAgent } from '@/hooks/useBackgroundAgent';
import { useStickToBottom } from '@/hooks/useStickToBottom';
import { useFileDropZone, type FileDrop } from '@/hooks/useFileDropZone';
import { PAGE_QUOTE_KEY_PREFIX } from '@/lib/page-actions/types';
import { organizeWindowTabs } from '@/lib/page-actions/channel';
import { label as ballLabel } from '@/lib/page-actions/ball-labels';
import { useStorageItem } from '@/hooks/useStorageItem';
import { lastSelectedModel, lastSelectedThinkingLevel as thinkingLevelStorage, providerCredentials, customProviders, type FollowUpDelivery, type ModelIdentity, type ThinkingLevel } from '@/lib/persistence/storage';
import { hasUsableModel } from '@/lib/providers/usable-models';
import type { Attachment } from '@/lib/agent/attachments';
import type { SlashPrompt } from '@/lib/ai-config/slash-prompt';
import type { SelectedSkill } from '@/lib/ai-config/selected-skills';
import type { SessionSnapshot } from '@/lib/ipc/protocol';
import { t } from '@/lib/i18n';
import { showConfirm } from '@/lib/ui/dialog';

// ─── ChatPage ───

const EMPTY_FOCUS_REQUEST: { id: number; text?: string } = { id: 0 };

export function ChatPage({
  visible,
  sessionId: propSessionId,
  isExternalTarget = true,
  autoFocus = true,
  cancelRequest,
  taskTranscript,
  transcriptRun,
  newChatFocusRequest = EMPTY_FOCUS_REQUEST,
  onOpenSettings,
  onNewChat,
  onNavigateChat,
  onTitleChange,
  pageQuoteTabId,
  onPageQuote,
  onLearningDraft,
  onOpenLibrary,
  sourceAnchor,
}: {
  visible: boolean;
  /** 多栏模式下由工作区显式指定该栏绑定的会话（`null` 表示新建空白会话）；缺省时回退 URL 路由参数。 */
  sessionId?: string | null;
  /** 是否作为网页划词引用与悬浮球投递的承接栏（多栏模式下仅当前激活/主栏为 true）。 */
  isExternalTarget?: boolean;
  /** 多栏模式下仅激活栏在挂载或回到聊天页时自动聚焦输入框。 */
  autoFocus?: boolean;
  /** 外部快捷键（如全局 Esc）请求中断本栏运行中任务时递增的信号。 */
  cancelRequest?: number;
  taskTranscript?: boolean;
  transcriptRun?: TaskRun;
  newChatFocusRequest?: { id: number; text?: string };
  onOpenSettings?: (section?: string) => void;
  onNewChat?: () => void;
  onNavigateChat: (path: string, replace?: boolean) => void;
  onTitleChange?: (title: string) => void;
  pageQuoteTabId?: number;
  onPageQuote?: () => void;
  onLearningDraft?: (leaveTranscript: boolean) => void;
  onOpenLibrary?: (favoriteId: string) => void;
  sourceAnchor?: { sessionId: string; anchors: string[]; requestId: number };
}) {
  const { sessionId: paramSessionId } = useParams<{ sessionId?: string }>();
  const targetSessionId = propSessionId !== undefined ? (propSessionId ?? undefined) : paramSessionId;
  const isNewChat = !targetSessionId || targetSessionId === 'new';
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
  const newChatSeeded = useRef(false);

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
    if (!isNewChat) {
      newChatSeeded.current = false;
      return;
    }
    newChatSeeded.current = false;
    let mounted = true;
    Promise.all([lastSelectedModel.getValue(), thinkingLevelStorage.getValue()]).then(([m, l]) => {
      if (!mounted) return;
      setTurnModel(m);
      setTurnThinking(l ?? 'medium');
      newChatSeeded.current = true;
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
  const needsReturnFocus = useRef(false);
  useLayoutEffect(() => {
    if (!visible || !isNewChat) {
      needsReturnFocus.current = true;
      return;
    }
    if (composerDispatching || !inputRef.current) return;
    const requested = handledFocusRequest.current !== newChatFocusRequest.id;
    if (!requested && (!needsReturnFocus.current || !autoFocus)) {
      if (!autoFocus) needsReturnFocus.current = false;
      return;
    }
    needsReturnFocus.current = false;
    handledFocusRequest.current = newChatFocusRequest.id;
    if (requested && newChatFocusRequest.text) inputRef.current.fill(newChatFocusRequest.text);
    else inputRef.current.focus();
  }, [visible, isNewChat, composerDispatching, newChatFocusRequest, inputRef, autoFocus]);

  const handledPageQuotes = useRef(new Set<string>());
  useEffect(() => {
    if (composerDispatching || !isExternalTarget) return;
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
          const payload = stored[key];
          const text = typeof payload === 'string' ? payload :
            payload && typeof payload === 'object' && 'draft' in payload ? payload.draft :
            payload && typeof payload === 'object' && 'text' in payload ? payload.text : undefined;
          if (typeof text !== 'string') continue;
          if (!handledPageQuotes.current.has(key)) {
            // VFS 划词引用带来源（文件名 + 预览地址）：胶囊与模型上下文都能回溯到文件。
            const quoteSource = payload && typeof payload === 'object' && 'source' in payload &&
              payload.source && typeof payload.source === 'object' &&
              typeof (payload.source as { title?: unknown }).title === 'string' &&
              typeof (payload.source as { url?: unknown }).url === 'string'
              ? payload.source as { title: string; url: string } : undefined;
            if (typeof payload === 'string' || (payload && typeof payload === 'object' && 'text' in payload)) {
              if (!inputRef.current?.insertQuote(text, quoteSource)) break;
            } else if (payload && typeof payload === 'object' && 'expires' in payload &&
              typeof payload.expires === 'number' && payload.expires > Date.now()) {
              // The ordinary composer can still be hidden behind a task or an overlay.
              // Wait for the next visible render before asking to append to a draft.
              if (taskTranscript || !visible) {
                onLearningDraft?.(!!taskTranscript);
                break;
              }
              if (!inputRef.current?.insertLearningDraft(text)) break;
            } else {
              handledPageQuotes.current.add(key);
              continue;
            }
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
  }, [composerDispatching, inputRef, isExternalTarget, onPageQuote, onLearningDraft, pageQuoteTabId, targetSessionId, taskTranscript, visible]);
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
    moveQueued,
    takeQueued,
    consumeFollowUp,
    selectConversationPage,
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
    subscribe: portSubscribe,
    unsubscribe: portUnsubscribe,
    resolveTool,
    resolvePermission,
    undoShellCheckpoint,
    setApprovalPolicy,
  } = useBackgroundAgent({
    onSessionCreated: useCallback((sessionId: string, title: string) => {
      onTitleChange?.(title);
      onNavigateChat(`/chat/${sessionId}`, true);
    }, [onNavigateChat, onTitleChange]),
    onSessionLoaded: useCallback((session: SessionSnapshot | null) => {
      if (!session) {
        if (sourceAnchor?.sessionId === targetSessionId) toast.error(t('vfs.library.sourceMissing'));
        onNavigateChat('/chat/new', true);
        return;
      }
      // 已有会话：本地草稿 seed 自会话行自己存的选择（而非全局）。模型 / provider
      // 为空（旧会话 / 旧备份）时置 null，让发送门禁拦下来提示用户重选。
      seedTurnFromSession(session.provider, session.model, session.thinkingLevel);
    }, [onNavigateChat, targetSessionId, seedTurnFromSession, sourceAnchor?.sessionId]),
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
  const approvalSessionId = isNewChat ? null : targetSessionId ?? null;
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

  const handledCancelRequest = useRef(cancelRequest ?? 0);
  useEffect(() => {
    if (cancelRequest === undefined || cancelRequest === handledCancelRequest.current) return;
    handledCancelRequest.current = cancelRequest;
    if (isAgentRunning) cancel();
  }, [cancelRequest, isAgentRunning, cancel]);

  // Subscribe to existing session or unsubscribe for new chat.
  //
  // Skip the subscribe IPC when the hook already considers this id active
  // (`activeSessionId === targetSessionId`). That's the case right after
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
    if (targetSessionId && targetSessionId !== activeSessionIdRef.current) {
      portSubscribe(targetSessionId);
    }
  }, [targetSessionId, isNewChat, portSubscribe, portUnsubscribe]);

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
  const favoriteChoices = useMemo(() => projectFavoriteChoices(messages, isAgentRunning), [messages, isAgentRunning]);
  const eligibleFavorites = useMemo(() => new Set(favoriteChoices.flatMap(choice => choice.anchors)), [favoriteChoices]);
  useEffect(() => setFavoriteTarget(null), [targetSessionId]);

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
    onDelete: activeSessionId && entryId
      ? () => void confirmDeleteMessage(activeSessionId, entryId) : undefined,
    deleteDisabled: isAgentRunning || isCompacting || taskRunActive,
  });

  const turns = useMemo(() => projectConversationTurns(messages), [messages]);
  const { bookmarks, setBookmarked } = useTurnBookmarks(activeSessionId);

  // Force-pin to bottom when switching sessions or opening a fresh chat.
  useEffect(() => {
    scrollToBottom({ force: true });
  }, [activeSessionId, isNewChat, scrollToBottom]);

  const consumedSource = useRef<string | null>(null);
  useEffect(() => {
    if (!sourceAnchor?.anchors.length || sourceAnchor.sessionId !== targetSessionId ||
      sourceAnchor.sessionId !== activeSessionId || !state.connected) return;
    const { sessionId, anchors, requestId } = sourceAnchor;
    const key = `${sessionId}:${requestId}`;
    if (consumedSource.current === key) return;
    const submit = () => revealSource(sessionId, anchors, requestId);
    if (!submit()) {
      const retry = window.setInterval(() => { if (submit()) window.clearInterval(retry); }, 250);
      return () => window.clearInterval(retry);
    }
  }, [activeSessionId, revealSource, targetSessionId, sourceAnchor, state.connected]);

  useEffect(() => {
    const result = state.sourceAnchorResult;
    if (!sourceAnchor || !result || result.requestId !== sourceAnchor.requestId ||
      result.sessionId !== sourceAnchor.sessionId || result.sessionId !== targetSessionId ||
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
    if (!target) return;
    consumedSource.current = key;
    const top = viewport.scrollTop + target.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    scrollToHistory(top - 12);
  }, [activeSessionId, isAgentRunning, messages, revealSource, targetSessionId, scrollToHistory, sourceAnchor,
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
      if (!isNewChat && targetSessionId !== activeSessionId) {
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
    [scrollToBottom, send, turnModel, turnThinking, approvalPolicy, isNewChat, targetSessionId, activeSessionId],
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
  const sessionLoading = !isNewChat && targetSessionId !== activeSessionId;
  const ballWindow = useRef<number | undefined>(undefined);
  const [organizingTabs, setOrganizingTabs] = useState(false);
  const organizingTabsRef = useRef(false);
  const handleOrganizeTabs = useCallback(async (undo?: string, targetWindowId?: number) => {
    if (organizingTabsRef.current) return;
    organizingTabsRef.current = true;
    setOrganizingTabs(true);
    const toastId = toast.loading(ballLabel(undo ? 'undo' : 'group') + '…');
    try {
      const windowId = targetWindowId ?? ballWindow.current ?? (await chrome.windows.getCurrent()).id;
      if (windowId === undefined) {
        toast.error(ballLabel('failed'), { id: toastId });
        return;
      }
      const res = await organizeWindowTabs(windowId, undo, turnModel ?? undefined);
      if ('error' in res) {
        toast.error(ballLabel(res.error), { id: toastId });
        return;
      }
      if (res.status === 'none') {
        toast.info(ballLabel('none'), { id: toastId });
        return;
      }
      toast.success(ballLabel(undo && res.status === 'done' ? 'undone' : res.status), {
        id: toastId,
        duration: res.undo ? 60_000 : 5_000,
        action: res.undo
          ? { label: ballLabel('undo'), onClick: () => void handleOrganizeTabs(res.undo, windowId) }
          : undefined,
      });
    } catch {
      toast.error(ballLabel('failed'), { id: toastId });
    } finally {
      organizingTabsRef.current = false;
      setOrganizingTabs(false);
    }
  }, [turnModel]);
  useEffect(() => {
    if (pageQuoteTabId === undefined) void chrome.windows.getCurrent().then(w => { ballWindow.current = w.id; });
  }, [pageQuoteTabId]);
  useEffect(() => {
    if (pageQuoteTabId !== undefined || !isExternalTarget) return;
    type Delivery = { kind: string; windowId: number; expected?: string | null; model?: ModelIdentity; title?: string; text: string };
    const deliver = (m: Delivery, sender: chrome.runtime.MessageSender, reply: (result: boolean | string | null) => void) => {
      if (!m || ballWindow.current === undefined || ballWindow.current !== m.windowId || sender.tab || sender.id !== chrome.runtime.id) return;
      if (m.kind === 'ball-destination') {
        reply(taskTranscript ? null : isNewChat ? activeSessionId : targetSessionId ?? null);
        return;
      }
      if (m.kind === 'ball-ready') {
        // 查看只读任务记录时先切回新对话，让后台轮询在 /chat/new 与全局种子就绪后再投递。
        if (taskTranscript) {
          onLearningDraft?.(true);
          reply(false);
          return;
        }
        reply(!sessionLoading && (!isNewChat || newChatSeeded.current) && state.connected);
        return;
      }
      if (m.kind !== 'ball-deliver' || taskTranscript || sessionLoading || (isNewChat && !newChatSeeded.current) || !state.connected) return;
      if (m.expected && m.expected !== activeSessionId) {
        reply(false);
        return;
      }
      onPageQuote?.();
      void send(m.text, undefined, m.expected ?? null, {
        model: turnModel ?? undefined, actionModel: m.model, thinkingLevel: turnThinking, approvalPolicy,
      }, undefined, 'queue', undefined, m.title ? { text: m.title, references: [] } : undefined, true)
        .then(r => reply(r.status === 'dispatched'), () => reply(false));
      return true;
    };
    chrome.runtime.onMessage.addListener(deliver);
    return () => chrome.runtime.onMessage.removeListener(deliver);
  }, [pageQuoteTabId, taskTranscript, isExternalTarget, sessionLoading, state.connected, onPageQuote, onLearningDraft, send, turnModel,
    turnThinking, approvalPolicy, activeSessionId, isNewChat, targetSessionId]);

  // 查看任务对话时保留原编辑器和模型，避免切换任务模型时清掉草稿图片。
  const ordinaryComposer = useRef<ReactElement | null>(null);
  const lastTranscriptId = useRef<string | undefined>(undefined);
  const composerSessionId = isNewChat ? (activeSessionId === lastTranscriptId.current ? null : activeSessionId) : targetSessionId ?? null;
  const latest = messages.at(-1);
  const suggestionSource = visible && !taskTranscript && !sessionLoading && state.connected && !isAgentRunning &&
    composerSessionId === activeSessionId && latest?.role === 'assistant' ? latest.entryId : undefined;
  const activeSuggestionSource = useRef(suggestionSource);
  activeSuggestionSource.current = suggestionSource;
  const composer = <ChatInput
        key={newChatFocusRequest.text ? newChatFocusRequest.id : 'chat'}
        ref={inputRef}
        followUpSuggestion={suggestionSource && suggestionSource === state.followUpSuggestion?.sourceEntryId ? state.followUpSuggestion : null}
        onConsumeFollowUp={async (session, source, action) => {
          const applied = await consumeFollowUp(session, source, action);
          return applied && activeSuggestionSource.current === source;
        }}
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
        onClearSession={clearSession}
        onDismissCompactionPrompt={dismissCompactionPrompt}
        onNewChat={onNewChat}
        onExitSidePanel={() => window.close()}
        onDispatchingChange={setComposerDispatching}
        queue={composerSessionId && composerSessionId === activeSessionId ? queue : []}
        queuePaused={queuePaused}
        onRemoveQueued={removeQueued}
        onMoveQueued={moveQueued}
        onOpenLibrary={onOpenLibrary}
        onPageSelected={(page, previous) => selectConversationPage(composerSessionId, page, previous)}
        onTakeQueued={takeQueued}
        onSendQueuedNow={sendQueuedNow}
        autoFocus={autoFocus}
      />;
  useLayoutEffect(() => {
    if (taskTranscript) lastTranscriptId.current = targetSessionId;
    else ordinaryComposer.current = composer;
  }, [composer, taskTranscript, targetSessionId]);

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

          {!sessionLoading && <ConversationMessages messages={messages} sessionId={activeSessionId}
            taskTranscript={taskTranscript} taskPageUrl={transcriptRun?.pageUrl} localDay={localDay}
            live={{
              branchInfo, effectiveRunning, isAgentRunning, isCompacting, pendingPermissions, pendingTools,
              quoteMessage, messageActions, handleEdit, handleRetry, handleFork, handleSwitchBranch, resolvePermission, resolveTool,
              undoShellCheckpoint,
              handleRecompact: (entryId, focusText) => compact({
                strategy: 'full',
                focus: focusText || undefined,
                explicit: true,
                recompactEntryId: entryId,
              }),
            }} />}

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
              onOrganizeTabs={
                typeof chrome.tabs?.group === 'function' && typeof chrome.tabGroups !== 'undefined'
                  ? () => void handleOrganizeTabs()
                  : () => inputRef.current?.fill(t('chat.session.exampleTabsPrompt'))
              }
              organizingTabs={organizingTabs}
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
                className="absolute bottom-3 right-3 size-8 rounded-full shadow-md border border-border/75 bg-popover backdrop-blur-md hover:bg-accent"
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
      {taskTranscript && !sessionLoading && <div key={`task-composer-${targetSessionId}`} className="contents">{composer}</div>}
      <ReplySelectionToolbar key={targetSessionId} root={selectionRoot} model={turnModel}
        onQuote={(text) => inputRef.current?.insertQuote(text) ?? false}
        onFavorite={activeSessionId && !sessionLoading ? async ({ entryId, text, markdown }) => {
          try {
            const favorite = await saveSnippetFavorite({ text, markdown, source: {
              kind: 'chat', sessionId: activeSessionId, entryId, title: sessionTitle.trim() || t('common.newChat'),
            } });
            toast.success(t('vfs.library.saved'), {
              action: onOpenLibrary ? { label: t('vfs.library.viewFavorite'), onClick: () => onOpenLibrary(favorite.id) } : undefined,
            });
          } catch { toast.error(t('vfs.library.actionFailed')); }
        } : undefined} />

      {favoriteTarget && favoriteTarget.sessionId === activeSessionId && !sessionLoading && (
        <MessageFavoriteDialog key={favoriteTarget.entryId}
          sessionId={favoriteTarget.sessionId} sessionTitle={sessionTitle} messages={messages}
          initialEntryId={favoriteTarget.entryId} choices={favoriteChoices}
          onClose={() => setFavoriteTarget(current => current === favoriteTarget ? null : current)}
          onOpenLibrary={onOpenLibrary} />
      )}

      {fileDrop.isOver && (
        // 纯视觉提示：pointer-events-none 让拖放事件照常落到下面的区域上
        <div
          aria-hidden
          className="pointer-events-none absolute inset-2 z-50 flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-primary/60 bg-surface-opaque/90 text-sm text-primary backdrop-blur-xs"
        >
          <Paperclip className="size-5" />
          {t('chat.composer.dropFiles')}
        </div>
      )}
    </div>
  );
}
