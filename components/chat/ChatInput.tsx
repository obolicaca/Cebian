import { Dialog as EditorDialog } from 'radix-ui';
import { TabIdentity } from './TabIdentity';
import { ConversationWebPages } from './ConversationWebPages';
import { composeInstruction, composerSnapshot, restorePromptBindings, restoreSkillBindings } from './composer-content';
import type { TaskContent } from '@/lib/tasks/types';
import { createAttachmentPreviews } from './library-preview';
import { prepareLibraryDraft, restoreCopiedFolder } from './library-import';
import { restoreAttachmentOrder, trimLibraryHistory } from './attachment-history';
import { ComposerUploadButton } from './ComposerUploadButton';
import type { LibraryPick } from './LibraryPicker';
import type { FolderSelection } from './ComposerFolderReview';
import type { ComposerDisplay } from '@/lib/agent/composer-display';
import { useState, useRef, useEffect, useLayoutEffect, useMemo, useCallback, useImperativeHandle, forwardRef, type KeyboardEvent, type Ref } from 'react';
import { AtSign, Box, Check, Eraser, FoldVertical, History, PanelRightClose, Scissors, Send, Settings, Square, SquarePen, MousePointer2, Paperclip, Smartphone, FileText, ListPlus, CornerDownRight, type LucideIcon } from 'lucide-react';
import { attachmentName, imageAttachmentSrc } from './attachment-pill';
import { capturePage, type CaptureMode } from '@/lib/image-editor/protocol';
import { isVfsPageUrl } from '@/lib/image-editor/capture-target';
import { editedAttachment } from '@/lib/image-editor/attachment';
import { editImage } from '@/components/image-editor/session';
import { LibraryUpload, viewSavedItem } from '@/components/layout/LibraryUpload';
import { UPLOADS_ROOT } from '@/lib/persistence/vfs-paths';
import { pngFilename, type EditableImage, type EditorResult } from '@/lib/image-editor/model';
import { attachmentToken, copiedAttachmentLabel, describeAttachmentTokens, findAttachmentTokens, stripAttachmentTokens, validateCopiedAttachment, type CopyableAttachment } from '@/lib/agent/attachment-tokens';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ComposerToolTooltip } from './ComposerToolTooltip';
import { ApprovalPolicySelector } from '@/components/chat/ApprovalPolicySelector';
import { ModelSelector } from '@/components/chat/ModelSelector';
import { ThinkingLevelSelector } from '@/components/chat/ThinkingLevelSelector';
import { RecordButton } from '@/components/chat/RecordButton';
import { ScreenshotButton } from '@/components/chat/ScreenshotButton';
import { MicButton } from '@/components/chat/MicButton';
import { ContextUsageIndicator } from '@/components/chat/ContextUsageIndicator';
import { CompactionPromptBar } from '@/components/chat/CompactionPromptBar';
import {
  SYSTEM_COMMANDS,
  canShowSystemCommands,
  filterSystemCommands,
  getSystemCommandHint,
  parseSystemCommand,
  type ParsedSystemCommand,
  type SystemCommand,
  type SystemCommandName,
} from '@/components/chat/system-commands';
import { activeCommandBindings, type SystemCommandBinding } from './command-bindings';
import { QueuedMessages } from '@/components/chat/QueuedMessages';
import { useSessionList } from '@/hooks/useSessionList';
import { useEmbeddedBrowserPanel } from '@/hooks/useEmbeddedBrowserPanel';
import { loadHistoryReference } from '@/lib/agent/history-reference';
import { useStorageItem } from '@/hooks/useStorageItem';
import { providerCredentials, customProviders as customProvidersStorage, followUpDelivery, type FollowUpDelivery, type ThinkingLevel, type ModelIdentity } from '@/lib/persistence/storage';
import type { CompactionStrategy, ContextUsage, FollowUpSuggestionView, QueuedPromptView, QueueMove } from '@/lib/ipc/protocol';
import { getChatThinkingLevels, clampChatThinkingLevel } from '@/lib/providers/thinking-levels';
import { resolveModel } from '@/lib/providers/resolve-model';
import { findCustomProvider } from '@/lib/providers/custom-models';
import { usesMagpieThinking, REFRESH_MAGPIE_THINKING, MAGPIE_THINKING_RETRY_DELAY } from '@/lib/providers/magpie-thinking';
import { magpieThinkingCatalog } from '@/lib/persistence/session-storage';
import { isUsableModel } from '@/lib/providers/usable-models';
import { startElementPicker, cancelElementPicker } from '@/lib/browser/element-picker';
import { listTabsNewestFirst } from '@/lib/browser/tab-opening-order';
import { scanPrompts, scanSkillIndex, type PromptMeta, type SkillMeta } from '@/lib/ai-config/scanner';
import { resolveSelectedSkills, type SelectedSkill } from '@/lib/ai-config/selected-skills';
import { findPromptTokens, findSkillTokens, findSlashToken, stripSkillTokens, tokensToSkills, type SkillToken, type SlashToken } from '@/lib/ai-config/skill-tokens';
import { findQuoteTokens, quoteToken, type QuoteSource } from '@/lib/agent/quote-tokens';
import { ComposerEditor, isComposerLineBreak, type ComposerEditorHandle } from '@/components/chat/ComposerEditor';
import { selectPrompt } from './prompt-reference';
import type { PromptBinding } from './prompt-bindings';
import { gatherTemplateVars } from '@/lib/ai-config/template-vars-sidepanel';
import type { SlashPrompt } from '@/lib/ai-config/slash-prompt';
import { COMPOSER_FILE_EXTENSIONS, COMPOSER_TASK_FILE_EXTENSIONS, COMPOSER_IMAGE_EXTENSIONS, MAX_ATTACHMENT_COUNT, type Attachment, type ImageAttachment } from '@/lib/agent/attachments';
import { isOfficeDocument } from '@/lib/content/office-formats';
import { useRecorder } from '@/hooks/useRecorder';
import { useComposerAttachments } from '@/hooks/useComposerAttachments';
import { releaseFolderUploads } from '@/lib/persistence/folder-uploads';
import { useSpeechRecognition } from '@/hooks/useSpeechRecognition';
import { appendTranscript, cleanTranscript } from '@/lib/speech/transcript';
import { correctTranscript } from '@/lib/speech/correction-channel';
import { openPermissionPage, openPermissionSettings, queryPermission } from '@/lib/ui/user-permission';
import { useMobileEmulation } from '@/hooks/useMobileEmulation';
import { formatCompactCount, isApplePlatform } from '@/lib/utils';
import { saveDownload } from '@/lib/browser/downloads';
import { t } from '@/lib/i18n';
import { findTabReferences, isReferenceableTab, splitTabReferenceContext, tabLink, tabReferenceToken } from '@/lib/agent/tab-references';
import { vfsFileName, vfsPathFromUrl } from '@/lib/persistence/vfs-paths';
import type { ApprovalPolicy } from '@/lib/agent/approval-policy';
import type { PromptDispatchResult, QueueTakeResult } from '@/hooks/useBackgroundAgent';

const SYSTEM_COMMAND_ICONS: Record<SystemCommandName, LucideIcon> = {
  new: SquarePen,
  clear: Eraser,
  compact: FoldVertical,
  prune: Scissors,
  exit: PanelRightClose,
};

interface ChatInputProps {
  onSend: (
    message: string,
    attachments: Attachment[] | undefined,
    expectedSessionId: string | null,
    slashPrompts: SlashPrompt[] | undefined,
    /** 任务运行中发送时的交付方式（排队 / 插话）；空闲时为 undefined（普通发送）。 */
    delivery: FollowUpDelivery | undefined,
    selectedSkills: SelectedSkill[] | undefined,
    composerDisplay?: ComposerDisplay,
  ) => Promise<PromptDispatchResult>;
  followUpSuggestion?: FollowUpSuggestionView | null;
  onConsumeFollowUp?: (sessionId: string, sourceEntryId: string, action: 'accept' | 'dismiss') => Promise<boolean>;
  onOpenSettings?: (section?: string) => void;
  isAgentRunning?: boolean;
  approvalPending?: boolean;
  onCancel?: () => void;
  /** User-message texts already sent in this session, oldest first. */
  userHistory?: string[];
  /** Conversation id; changing it resets history navigation state. */
  sessionId?: string | null;
  /** 本轮选中的模型 / 思考档（受控）。由 ChatPage 持有：新对话从全局种子 seed、
   *  已有会话从会话行 seed；切换走 onModelChange / onThinkingChange。 */
  model: ModelIdentity | null;
  thinkingLevel: ThinkingLevel;
  onModelChange: (model: ModelIdentity) => void;
  onThinkingChange: (level: ThinkingLevel) => void;
  approvalPolicy: ApprovalPolicy;
  onApprovalPolicyChange: (policy: ApprovalPolicy) => void;
  approvalPolicyDisabled?: boolean;
  /** 当前上下文占用；`null`（还没收到后台快照）时不渲染占用环。 */
  contextUsage: ContextUsage | null;
  /** 后台会话是否非空闲（回复 / 压缩中，含等待工具或授权裁决——`isAgentRunning` 在那时
   *  为 false，但后台仍不受理压缩）。用于置灰「立即压缩」。 */
  agentBusy?: boolean;
  /** 手动压缩上下文（`/compact`、80% 提醒卡片与占用环「立即压缩」共用同一入口）。 */
  onCompact?: (options?: { strategy?: CompactionStrategy; focus?: string; explicit?: boolean }) => void;
  /** 清空当前会话的全部消息与上下文（`/clear`）。 */
  onClearSession?: () => void;
  /** 暂缓本会话的 80% 主动压缩提醒（点「暂不压缩」）。 */
  onDismissCompactionPrompt?: () => void;
  /** 开启新对话（`/new`）。 */
  onNewChat?: () => void;
  /** 关闭侧边栏（`/exit`）。 */
  onExitSidePanel?: () => void;
  /** 发送进行中（上锁到派发完成）的起止通知。聊天页据此决定拖放区此刻能不能接收文件。 */
  onOpenLibrary?: (favoriteId: string) => void;
  onPageSelected?: (page: { url: string; title: string; tabId: number }, reboundFrom?: number) => void;
  onDispatchingChange?: (dispatching: boolean) => void;
  /** 后台保管的排队 / 插话消息（issue #96），显示在输入框上方。 */
  queue?: QueuedPromptView[];
  queuePaused?: boolean;
  onRemoveQueued?: (id: string) => void;
  onMoveQueued?: (sessionId: string, move: QueueMove) => void;
  /** 取回一条排队消息的完整内容（后台同时移出队列）。 */
  onTakeQueued?: (id: string) => Promise<QueueTakeResult>;
  onSendQueuedNow?: (id: string) => void;
  /** 多栏模式下仅激活栏自动接管空闲焦点，避免非激活栏抢焦点。 */
  autoFocus?: boolean;
}

/** 暴露给父组件的 imperative handle：允许欢迎页等外部入口填入文本并聚焦输入框，
 *  同时仍由 ChatInput 持有 value 状态。 */
export interface ChatInputHandle {
  focus: () => void;
  fill: (text: string) => void;
  insertQuote: (text: string, source?: QuoteSource) => boolean;
  insertLearningDraft: (text: string) => boolean;
  /** 聊天页拖放区放下的文件；`folders` 是被排除的文件夹名，只用来提示。 */
  addFiles: (files: readonly File[], folders: readonly string[]) => void;
  addWebImages: (urls: readonly string[], unreadable: boolean) => void;
}

const MENU_CLASS =
  'chat-menu-text absolute -inset-x-px bg-popover border border-border rounded-lg shadow-xl z-50 animate-in slide-in-from-bottom-1 fade-in duration-150 overflow-hidden';
const MENU_LIST_CLASS = 'max-h-52 overflow-y-auto';
const SLASH_MENU_LIST_CLASS = 'max-h-72 overflow-y-auto';
const MENU_SECTION_CLASS = 'px-3 py-1 text-[0.85em] text-muted-foreground';
const MENU_ROW_CLASS =
  'flex w-full gap-2.5 px-3 py-2 text-left transition-colors hover:bg-accent/50 data-[highlighted]:bg-accent data-[highlighted]:hover:bg-accent';
const MENU_FOOTER_CLASS = 'flex items-center gap-1.5 p-1.5';
const MENU_SEARCH_CLASS =
  'chat-menu-text w-full rounded-md border border-border bg-transparent px-2 py-1 outline-none focus:border-primary focus:ring-1 focus:ring-primary/40';

// Search is the stop after the last result and before the first.
function stepPickerChoice(current: number | null, count: number, forward: boolean): number | null {
  const search = count;
  const index = current !== null && current < count ? current : search;
  const next = (index + (forward ? 1 : count)) % (count + 1);
  return next === search ? null : next;
}

type TaskEditorProps = Pick<ChatInputProps, 'model' | 'onOpenSettings'> & {
  taskDraft: TaskContent;
  readDraft?: Ref<() => Promise<TaskContent>>;
  onDraftChange?: (content: TaskContent) => void;
} & { [K in Exclude<keyof ChatInputProps, 'model' | 'onOpenSettings'>]?: never };

export const ChatInput = forwardRef<ChatInputHandle, (ChatInputProps & { taskDraft?: never; readDraft?: never; onDraftChange?: never }) | TaskEditorProps>(function ChatInput(
  { taskDraft, readDraft, onDraftChange, followUpSuggestion, onConsumeFollowUp, onSend, onOpenSettings, isAgentRunning, approvalPending, onCancel, userHistory, sessionId, model: currentModel, thinkingLevel: currentThinkingLevel = 'off', onModelChange, onThinkingChange, approvalPolicy = 'ask', onApprovalPolicyChange, approvalPolicyDisabled, contextUsage = null, agentBusy, onCompact, onClearSession, onDismissCompactionPrompt, onNewChat, onExitSidePanel, onDispatchingChange, queue = [], queuePaused = false, onOpenLibrary, onPageSelected, onRemoveQueued, onMoveQueued, onTakeQueued, onSendQueuedNow, autoFocus = true },
  ref,
) {
  const [initialDraft] = useState(taskDraft);
  const [composer, setComposer] = useState<{
    value: string;
    bindings: readonly SkillToken[];
    selectedPrompts: readonly PromptBinding[];
    selectedCommands: readonly SystemCommandBinding[];
  }>(() => {
    const value = initialDraft?.composerDisplay?.text ?? [
      initialDraft?.instruction, ...[...(initialDraft?.slashPrompts ?? []), ...(initialDraft?.selectedSkills ?? [])].map(item => '/' + item.name),
    ].filter(Boolean).join(' ');
    return {
      value,
      bindings: restoreSkillBindings(value, initialDraft?.selectedSkills, initialDraft?.composerDisplay),
      selectedPrompts: restorePromptBindings(value, initialDraft?.slashPrompts, initialDraft?.composerDisplay),
      selectedCommands: [],
    };
  });
  const { value, bindings, selectedPrompts, selectedCommands } = composer;
  const selectedPromptsRef = useRef(selectedPrompts);
  selectedPromptsRef.current = selectedPrompts;
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;
  const selectedCommandsRef = useRef(selectedCommands);
  selectedCommandsRef.current = selectedCommands;
  const setValue = useCallback((value: string) => {
    setComposer(prev => {
      if (value === prev.value) return prev;
      // 听写等外部写入保留两侧未变的引用。
      const delta = value.length - prev.value.length;
      const keep = <T extends SkillToken | PromptBinding | SystemCommandBinding>(token: T): T[] => {
        if (value.startsWith(prev.value.slice(0, token.to))) return [token];
        if (!value.endsWith(prev.value.slice(token.from))) return [];
        return [{ ...token, from: token.from + delta, to: token.to + delta }];
      };
      return {
        value,
        bindings: prev.bindings.flatMap(keep),
        selectedPrompts: prev.selectedPrompts.flatMap(keep),
        selectedCommands: prev.selectedCommands.flatMap(keep),
      };
    });
  }, []);
  const embeddedBrowserPanel = useEmbeddedBrowserPanel();
  const [tabMenu, setTabMenu] = useState<{ from: number; to: number; query: string } | null>(null);
  const [browserTabs, setBrowserTabs] = useState<chrome.tabs.Tab[]>([]);
  const [tabFailures, setTabFailures] = useState<Record<string, string>>({});
  const [activeReferenceChoice, setActiveReferenceChoice] = useState<number | null>(null);
  useEffect(() => {
    setTabMenu(null);
    setTabFailures({});
  }, [sessionId]);
  const tabMenuOpen = tabMenu !== null;
  const { sessions, loading: historyLoading } = useSessionList(tabMenuOpen);
  const historySelection = useRef(0);
  const [historyPending, setHistoryPending] = useState(false);
  useLayoutEffect(() => {
    setHistoryPending(false);
    return () => { historySelection.current++; };
  }, [tabMenu, sessionId, value]);
  const tabMenuRef = useRef<HTMLDivElement>(null);
  const referenceSearchRef = useRef<HTMLInputElement>(null);
  const tabTriggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!tabMenuOpen) return;
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || tabMenuRef.current?.contains(target) || tabTriggerRef.current?.contains(target)) return;
      setTabMenu(null);
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    return () => document.removeEventListener('pointerdown', dismissOutside, true);
  }, [tabMenuOpen]);
  useEffect(() => {
    if (!tabMenuOpen) return;
    let current = true;
    void listTabsNewestFirst()
      .then((tabs) => {
        if (current) setBrowserTabs(tabs);
      })
      .catch(() => { if (current) setBrowserTabs([]); });
    return () => { current = false; };
  }, [tabMenuOpen]);

  const tabDomain = (tab: chrome.tabs.Tab) => {
    try { return new URL(tab.url ?? '').hostname; } catch { return ''; }
  };
  const visibleTabs = tabMenu ? browserTabs.filter((tab) =>
    ((tab.title ?? '') + ' ' + tabDomain(tab)).toLowerCase().includes(tabMenu.query.toLowerCase())) : [];
  const referencedTabs = new Set(findTabReferences(value).map(({ ref }) => `${ref.tabId}:${ref.url}`));
  const selectableTabs = visibleTabs.filter((tab) => tab.id !== undefined);
  const tabTitle = (tab: chrome.tabs.Tab) => {
    // VFS 预览页的标签标题是固定的「VFS — Cebian」，用 hash 里的文件名代替；根目录回落原标题。
    const vfsPath = tab.url ? vfsPathFromUrl(tab.url) : undefined;
    const vfsName = vfsPath === '/' ? '' : vfsPath && vfsFileName(vfsPath);
    if (vfsName) return vfsName;
    const link = tab.url && tabLink(tab.url);
    return (tab.title !== tab.url && tab.title) || (link && tabDomain(tab)) || t('chat.composer.tabUntitled');
  };
  const historyChoices = sessions.filter((session) => session.id !== sessionId && session.messageCount > 0);
  const visibleHistory = tabMenu ? historyChoices.filter((session) =>
    session.title.toLowerCase().includes(tabMenu.query.trim().toLowerCase())) : [];
  useEffect(() => {
    if (!tabMenuOpen || activeReferenceChoice === null) return;
    tabMenuRef.current?.querySelector('[data-highlighted]')?.scrollIntoView({ block: 'nearest' });
  }, [tabMenuOpen, activeReferenceChoice]);

  const insertTabs = (tabs: chrome.tabs.Tab[]) => {
    if (!tabMenu || !tabs.length) return;
    const tokens = tabs.flatMap((tab) => tab.id === undefined ? [] : [
      tabReferenceToken({ id: crypto.randomUUID(), tabId: tab.id, title: tabTitle(tab), url: tab.url ?? '',
        // VFS 页 hash 路由不更新 tab.url：把创建引用那一刻的文件路径固化进 token。
        ...(tab.url && vfsPathFromUrl(tab.url) !== undefined && { vfsPath: vfsPathFromUrl(tab.url) }) }),
    ]);
    const editor = editorRef.current;
    if (!editor || !tokens.length) return;
    const insertion = tokens.join(' ') + ' ';
    if (sessionId) for (const tab of tabs) {
      if (tab.id !== undefined && tab.url) onPageSelected?.({ tabId: tab.id, title: tabTitle(tab), url: tab.url });
    }
    editor.replaceRange(tabMenu.from, tabMenu.to, insertion);
    const caret = tabMenu.from + insertion.length;
    editor.focus();
    setTabMenu({ ...tabMenu, from: caret, to: caret, query: '' });
    setActiveReferenceChoice(null);
  };
  // 光标正在编辑的 `/xxx` 词段（斜杠菜单触发器）；null = 不挂菜单。
  const [slashToken, setSlashToken] = useState<SlashToken | null>(null);
  const menuOpen = slashToken !== null;
  const [slashSearch, setSlashSearch] = useState<string | null>(null);
  // 本轮挂着的斜杠提示词。选中 `/x` 不把正文倒进输入框，而是在光标处插入一枚
  // `/名字` 内联胶囊（ComposerEditor 的 replace 装饰），正文在发送时自成信封里的一段，
  // 不掺进用户自己敲的话（issue #53）。胶囊是原子范围：整块删除，不可拆半。
  const insertHistory = async (id: string) => {
    if (!tabMenu || historyPending || isDispatchingRef.current) return;
    const seq = ++historySelection.current;
    const editor = editorRef.current;
    setHistoryPending(true);
    try {
      const token = await loadHistoryReference(id);
      if (historySelection.current !== seq || !editor || editorRef.current !== editor || isDispatchingRef.current) return;
      if (!token) {
        toast.error(t('chat.composer.historyReferenceUnavailable'));
        return;
      }
      editor.replaceRange(tabMenu.from, tabMenu.to, token + ' ');
      setTabMenu(null);
      editor.focus();
    } catch {
      if (historySelection.current === seq) toast.error(t('chat.composer.historyReferenceUnavailable'));
    } finally {
      if (historySelection.current === seq) setHistoryPending(false);
    }
  };

  const historyReferences = useMemo(() => findQuoteTokens(value).flatMap(({ title, sessionId }) =>
    title === undefined ? [] : [{ title, sessionId }]), [value]);

  // 选中一条提示词要 await 读 VFS + 采集模板变量（页面脚本注入、剪贴板），期间用户可能
  // 已经切了会话、又点了另一条、把已挂的标记退格摘掉，或者干脆已经把消息发出去了。
  // 这四处都自增，选中落定前比对世代号，过期的结果直接丢弃。
  const slashPromptSeqRef = useRef(0);
  const [prompts, setPrompts] = useState<PromptMeta[]>([]);
  const [skills, setSkills] = useState<SkillMeta[]>([]);
  // 内联 pill 与发送解析共用的派生值：文档里的 Skill 引用（按出现顺序、去重）。
  // 聊天模式下把内置指令名一并排除出「未显式选择的 Skill 自动匹配」，避免同名 Skill 劫持内置指令；
  // 从菜单显式点击同名 Skill 时会带入显式 binding，仍可正常作为 Skill 插入。
  const promptNames = useMemo(() => [
    ...prompts.map(p => p.name),
    ...selectedPrompts.map(p => p.name),
    ...(!initialDraft ? SYSTEM_COMMANDS.map(c => c.name) : []),
  ], [prompts, selectedPrompts, initialDraft]);
  const docTokens = useMemo(() => findSkillTokens(value, skills, promptNames, bindings), [value, skills, promptNames, bindings]);
  const docSkills = useMemo(() => tokensToSkills(docTokens), [docTokens]);

  const [selectedPromptIndex, setSelectedPromptIndex] = useState<number | null>(null);
  const [isPicking, setIsPicking] = useState(false);

  // History navigation: null = editing the current draft; otherwise points
  // into `userHistory`. `draft` stashes whatever the user had typed before
  // entering history mode so we can restore it on ↓-past-end.
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [draft, setDraft] = useState<typeof composer>();
  const { supported: mobileSupported, isActiveTabMobile, toggle: toggleMobile } = useMobileEmulation();
  // 当前窗口激活标签是否为本扩展 VFS 页：整页长截图对扩展页不可用，菜单里明示原因。
  const [vfsTarget, setVfsTarget] = useState(false);
  useEffect(() => {
    const refresh = () => {
      chrome.tabs.query({ active: true, currentWindow: true })
        .then(([tab]) => setVfsTarget(isVfsPageUrl(tab?.url)))
        .catch(() => setVfsTarget(false));
    };
    refresh();
    chrome.tabs.onActivated.addListener(refresh);
    chrome.tabs.onUpdated.addListener(refresh);
    return () => {
      chrome.tabs.onActivated.removeListener(refresh);
      chrome.tabs.onUpdated.removeListener(refresh);
    };
  }, []);
  const editorRef = useRef<ComposerEditorHandle>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const slashTriggerRef = useRef<HTMLButtonElement>(null);
  const slashSearchRef = useRef<HTMLInputElement>(null);
  const slashDismissed = useRef(false);
  const dismissSlashMenu = useCallback(() => {
    slashDismissed.current = true;
    setSlashToken(null);
    setSlashSearch(null);
  }, []);
  const sessionIdRef = useRef<string | null>(sessionId ?? null);
  sessionIdRef.current = sessionId ?? null;
  const libraryDraftGeneration = useRef(0);
  const webDropDraft = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const draft = new AbortController();
    webDropDraft.current = draft;
    return () => draft.abort();
  }, [sessionId]);

  const [providers] = useStorageItem(providerCredentials, {});
  const [customProviderList] = useStorageItem(customProvidersStorage, []);
  const [thinkingCatalog] = useStorageItem(magpieThinkingCatalog, null);
  const selectedProviderKey = currentModel?.provider;
  const selectedModelId = currentModel?.modelId;
  const selectedProvider = selectedProviderKey && findCustomProvider(customProviderList, selectedProviderKey);
  const selectedBaseUrl = selectedProvider ? selectedProvider.baseUrl : undefined;
  const refreshThinking = !!selectedProvider && usesMagpieThinking(selectedProvider) &&
    selectedProvider.models.some(model => model.modelId === selectedModelId);
  useEffect(() => {
    if (!refreshThinking || !selectedProviderKey) return;
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const request = () => chrome.runtime.sendMessage({
      type: REFRESH_MAGPIE_THINKING, provider: selectedProviderKey, modelId: selectedModelId,
    }).catch(() => false);
    const refresh = () => {
      void request().then(ok => {
        if (disposed) return;
        if (ok) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
        } else if (retryTimer === undefined) {
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            void request();
          }, MAGPIE_THINKING_RETRY_DELAY);
        }
      });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      window.removeEventListener('focus', refresh);
    };
  }, [refreshThinking, selectedProviderKey, selectedModelId, selectedBaseUrl]);
  // 任务运行中发送按钮使用设置项，键盘回车固定排队。
  const [defaultDelivery] = useStorageItem(followUpDelivery, 'queue');
  const buttonDelivery = approvalPending ? 'queue' : defaultDelivery;
  const applePlatform = isApplePlatform();
  const steerShortcut = applePlatform ? '⌘+Shift+Enter' : 'Ctrl+Shift+Enter';

  // 当前模型解析成 pi-ai Model（内置 + 自定义统一走 resolveModel）。是否支持图片 /
  // 支持哪些思考档 等能力派生共用这一次解析，避免多份内联解析各自漂移
  const resolvedModel = useMemo(
    () => (currentModel ? resolveModel(currentModel, providers, customProviderList, thinkingCatalog) : null),
    [currentModel, providers, customProviderList, thinkingCatalog],
  );

  // 选中的模型是否还选得出来。`resolveModel` 不看凭据（凭据被删也照样解析成功），因此
  // 不能拿它当门禁——发送前的拦截与 ModelSelector 的失效标记共用 `isUsableModel`
  // 这一个判据（issue #62）。
  const modelUsable = useMemo(
    () => !!currentModel && isUsableModel(currentModel, providers, customProviderList),
    [currentModel, providers, customProviderList],
  );

  // 当前模型支持的思考档：pi 按模型 thinkingLevelMap 推导（非推理模型只返回 ['off']），
  // 多于一档可选时才显示选择器。存的档位可能超出当前模型上限（切到弱模型）→ 夹进支持集
  // 仅供高亮显示、不改全局偏好（切回强模型仍恢复）；后台派发时对同一模型做同样的 clamp，
  // 故显示与实际发出一致
  const thinkingLevels = useMemo(
    () => (resolvedModel ? getChatThinkingLevels(resolvedModel) : []),
    [resolvedModel],
  );
  const displayThinkingLevel = resolvedModel
    ? clampChatThinkingLevel(resolvedModel, currentThinkingLevel)
    : currentThinkingLevel;

  // 当前模型是否支持图片（多模态/VLM）输入：读 pi-ai Model.input 是否含 'image'
  const supportsImage = resolvedModel?.input?.includes('image') ?? false;
  // 聊天可以在选模型前准备图片，定时任务仍按任务模型的能力接纳附件。
  const canDraftImages = supportsImage || (!initialDraft && !modelUsable);
  const canDraftImagesRef = useRef(canDraftImages);
  canDraftImagesRef.current = canDraftImages;

  // 截图 await 期间用户可能切到了纯文本模型，用 ref 同步读取最新的 supportsImage，
  // 避免迟到的截图被追加。
  const supportsImageRef = useRef(supportsImage);
  supportsImageRef.current = supportsImage;

  // Guard the short dispatch window: recorder finalization plus prompt
  // delivery / one fast reconnect retry. Once the prompt is dispatched,
  // the composer becomes editable again while the agent replies.
  const isDispatchingRef = useRef(false);
  const [isDispatching, setIsDispatching] = useState(false);
  useEffect(() => {
    onDispatchingChange?.(isDispatching);
  }, [isDispatching, onDispatchingChange]);

  const [recordingComposer] = useState(() => initialDraft ? Symbol('task') : undefined);
  const isComposerLocked = useCallback(() => isDispatchingRef.current, []);
  const {
    attachments, getAttachments, freeSlots, updateAttachments, ingestFiles, ingestWebImages, ingestFolder, folderMaxBytes, waitForIntake, pendingOffice,
  } = useComposerAttachments({ canDraftImages, isLocked: isComposerLocked, initial: initialDraft?.attachments, taskDraft: !!initialDraft, recordingComposer });
  const [filePreviews] = useState(() => createAttachmentPreviews(getAttachments));
  useLayoutEffect(() => filePreviews.sync(), [attachments, filePreviews]);
  useLayoutEffect(() => filePreviews.clear, [filePreviews]);
  // 检查输入框是否存在会阻止句首内置指令生效的附加内容（提示词 / 附件 / Skill / 网页引用 / 摘录引用）。
  const hasSystemCommandExtraContent = useCallback((text: string, skillTokenCount: number) => Boolean(
    selectedPromptsRef.current.length
    || getAttachments().length
    || pendingOffice.length
    || skillTokenCount
    || findTabReferences(text).length
    || findQuoteTokens(text).length,
  ), [getAttachments, pendingOffice.length]);

  // 已成型的指令 / Skill / 提示词胶囊都不再触发斜杠菜单。
  const menuTokens = useCallback((text: string) => {
    const skillTokens = findSkillTokens(text, skills, promptNames, bindingsRef.current);
    const commandTokens = !initialDraft ? activeCommandBindings(text, selectedCommandsRef.current) : [];
    return [
      ...commandTokens,
      ...skillTokens,
      ...selectedPromptsRef.current,
    ];
  }, [skills, promptNames, initialDraft]);
  const uploadExtensions = initialDraft ? COMPOSER_TASK_FILE_EXTENSIONS : COMPOSER_FILE_EXTENSIONS;

  const [imageMount, setImageMount] = useState<{ ready: (element: HTMLElement) => void }>();
  const [imageSave, setImageSave] = useState<{
    source: File;
    dismiss?: AbortSignal;
    switchedFromComposer?: boolean;
    signal: AbortSignal;
    close: () => void;
  }>();
  const imageEdit = useRef<AbortController | null>(null);
  const editableImages = useRef(new WeakMap<ImageAttachment, EditableImage>());
  useLayoutEffect(() => () => imageEdit.current?.abort(), [sessionId]);
  const [savedIds] = useState(() => {
    const ids = new WeakMap<Attachment, string>();
    initialDraft?.attachments?.forEach((att, index) => {
      const saved = initialDraft.composerDisplay?.attachments?.[index];
      if (saved?.type === att.type) ids.set(att, saved.id);
    });
    return ids;
  });
  const attachmentIds = useRef(savedIds);
  const pastedAttachmentIds = useRef(new Set<string>());
  const removedPastes = useRef(new Map<string, Attachment>());
  useEffect(() => {
    const stash = removedPastes.current;
    return () => { void releaseFolderUploads([...stash.values()]); };
  }, []);
  const inlineAttachments = useMemo(() => {
    const inline = new Map<string, Attachment>();
    for (const att of attachments) {
      const id = attachmentIds.current.get(att) ?? crypto.randomUUID();
      attachmentIds.current.set(att, id);
      inline.set(id, att);
    }
    return inline;
  }, [attachments]);
  const [restoredTokens] = useState(() => new Set(findAttachmentTokens(initialDraft?.composerDisplay?.text ?? '').map(({ id }) => id)));
  const previousAttachmentTokens = useRef(restoredTokens);

  const handleModelSelect = useCallback((provider: string, modelId: string) => {
    onModelChange?.({ provider, modelId });
  }, [onModelChange]);

  const handleThinkingSelect = (level: ThinkingLevel) => {
    onThinkingChange?.(level);
  };

  // ─── 语音输入（本地优先、云端兜底的语音识别）──────────────────────
  // hook 持有在 ChatInput 这一层（而非 MicButton 内），因为识别结果要写进本
  // 输入框。
  //
  // 设计（「直接改 input」）：interim 直接作为 value 末尾的「未定稿后缀」写进
  // 真实 value——输入框始终可编辑（不 readOnly、不屏蔽键盘）。
  //
  // 两个 ref 保证正确：
  //  - interimSuffixRef：当前挂在 value 末尾的未定稿后缀（含补的空格），下一段
  //    interim/final 到来时按其长度精确剥掉再追加。
  //  - lastSpeechValueRef：上次由语音写入的完整 value。若当前 value 与之不等，
  //    说明用户/历史/斜杠菜单等外部路径改了 value——此时不剥旧后缀，直接以当前
  //    value 为新 base 往后追加，绝不删用户内容（符合「编辑时说话是用户自己的
  //    事」，且保证无数据丢失）。
  const valueRef = useRef(value);
  valueRef.current = value;
  const interimSuffixRef = useRef('');
  const lastSpeechValueRef = useRef(value);
  const dictationRef = useRef<{ base: string; model: ModelIdentity | null; edited: boolean } | null>(null);
  const polishRequestRef = useRef(0);
  const micRequestRef = useRef(0);
  const sendingDictationRef = useRef(false);
  const awaitingMicPermission = useRef<(() => void) | null>(null);

  // 计算本次语音写入的 base：value 自上次语音写入后被外部改动 → 以当前 value 为
  // base（不剥后缀）；否则按已知后缀长度精确剥掉。
  const speechBase = (): string => {
    const cur = valueRef.current;
    // 外部改过 value（用户/历史/斜杠菜单），丢弃旧后缀跟踪，以当前 value 为 base。
    if (cur !== lastSpeechValueRef.current) {
      if (dictationRef.current) dictationRef.current.edited = true;
      return cur;
    }
    const suffixLen = interimSuffixRef.current.length;
    return suffixLen > 0 ? cur.slice(0, cur.length - suffixLen) : cur;
  };

  const writeSpeechValue = (next: string, suffix: string) => {
    interimSuffixRef.current = suffix;
    lastSpeechValueRef.current = next;
    valueRef.current = next;
    setValue(next);
    setHistoryIndex(null);
  };

  // 实时中间结果：以当前 base 追加最新 interim 预览。
  const handleInterim = useCallback((interimRaw: string) => {
    const base = speechBase();
    const next = appendTranscript(base, interimRaw);
    writeSpeechValue(next, next.slice(base.length));
  }, []);

  // Show final recognition results immediately, before the model call.
  const commitTranscript = useCallback((text: string) => {
    const base = speechBase();
    const next = appendTranscript(base, text);
    writeSpeechValue(next, '');
  }, []);

  // 把当前未定稿的 interim 后缀就地清洗定稿，返回定稿后的文本。用于停止 / 发送
  // 前，确保「正在说的那句」不丢、且 CJK 空格被清掉。
  const finalizePendingInterim = useCallback((): string => {
    if (!interimSuffixRef.current) return valueRef.current;
    if (valueRef.current !== lastSpeechValueRef.current) {
      interimSuffixRef.current = '';
      return valueRef.current;
    }
    const base = speechBase();
    const finalized = appendTranscript(base, cleanTranscript(interimSuffixRef.current));
    writeSpeechValue(finalized, '');
    return finalized;
  }, []);

  const finishDictation = () => {
    const draftWasEdited = valueRef.current !== lastSpeechValueRef.current;
    const rawDraft = finalizePendingInterim();
    const dictation = dictationRef.current;
    dictationRef.current = null;
    if (sendingDictationRef.current || !dictation?.model || dictation.edited ||
      draftWasEdited || !rawDraft.startsWith(dictation.base)) return;
    const transcript = rawDraft.slice(dictation.base.length).trim();
    if (!transcript) return;
    const request = ++polishRequestRef.current;
    const model = dictation.model;
    void correctTranscript(transcript, model).then((polished) => {
      if (request !== polishRequestRef.current || valueRef.current !== rawDraft || polished === transcript) return;
      const polishedDraft = appendTranscript(dictation.base, polished);
      writeSpeechValue(polishedDraft, '');
      toast(t('chat.composer.voicePolished'), {
        action: {
          label: t('chat.composer.voiceRestoreOriginal'),
          onClick: () => {
            if (request === polishRequestRef.current && valueRef.current === polishedDraft) writeSpeechValue(rawDraft, '');
          },
        },
      });
    });
  };

  // 归一化错误 → toast / 引导。`not-allowed` 兜底处理「query 返回 unknown 后
  // 实际未授权」的情况：打开授权页。
  const handleSpeechError = useCallback((kind: string) => {
    switch (kind) {
      case 'not-allowed':
        void openPermissionPage('microphone').then((opened) => {
          if (opened) toast.info(t('chat.composer.voiceNeedPermission'));
        });
        break;
      case 'language-unavailable':
        toast.error(t('chat.composer.voiceLanguageUnavailable'));
        break;
      case 'no-speech':
        toast.info(t('chat.composer.voiceNoSpeech'));
        break;
      case 'audio-capture':
        toast.error(t('chat.composer.voiceAudioCapture'));
        break;
      // network：云端识别连不上（如国内云端被墙 / 断网）——给网络专属提示。
      case 'network':
      case 'startup-timeout':
      case 'service-unavailable':
        toast.error(t('chat.composer.voiceNetworkFailed'));
        break;
      // unknown：无法归类，通用失败提示。
      case 'unknown':
        toast.error(t('chat.composer.voiceFailed'));
        break;
      // aborted 不会经此上报；其余忽略。
      default:
        break;
    }
  }, []);

  const speech = useSpeechRecognition({
    onInterim: handleInterim,
    onFinal: commitTranscript,
    onSegmentEnd: finalizePendingInterim,
    onFinish: finishDictation,
    onError: handleSpeechError,
  });

  const speechActive = speech.state === 'listening' || speech.state === 'preparing';
  const startDictation = useCallback(() => {
    if (dictationRef.current || isDispatchingRef.current || sendingDictationRef.current) return;
    polishRequestRef.current++;
    lastSpeechValueRef.current = valueRef.current;
    interimSuffixRef.current = '';
    dictationRef.current = { base: valueRef.current, model: modelUsable ? currentModel ?? null : null, edited: false };
    void speech.start({ preferLocalDownload: embeddedBrowserPanel === true });
  }, [speech.start, currentModel, modelUsable, embeddedBrowserPanel]);

  const handleMicClick = useCallback(async () => {
    if (speechActive) {
      void speech.stop();
      return;
    }
    const request = ++micRequestRef.current;
    const isCurrent = () => request === micRequestRef.current;
    const perm = await queryPermission('microphone');
    if (!isCurrent()) return;
    if (perm === 'granted' || perm === 'unknown') {
      awaitingMicPermission.current?.();
      startDictation();
      return;
    }
    if (perm === 'denied') {
      void openPermissionSettings('microphone').then((opened) => {
        if (opened) toast.error(t('chat.composer.voiceDenied'));
      });
      return;
    }
    awaitingMicPermission.current?.();
    const permission = await navigator.permissions.query({ name: 'microphone' as PermissionName }).catch(() => null);
    if (!isCurrent()) return;
    if (permission) {
      const resume = () => {
        if (!isCurrent()) return;
        if (permission.state === 'denied') {
          cleanup();
        } else if (permission.state === 'granted' && document.visibilityState === 'visible') {
          cleanup();
          startDictation();
        }
      };
      const cleanup = () => {
        permission.removeEventListener('change', resume);
        document.removeEventListener('visibilitychange', resume);
        awaitingMicPermission.current = null;
      };
      awaitingMicPermission.current = cleanup;
      permission.addEventListener('change', resume);
      document.addEventListener('visibilitychange', resume);
    }
    const opened = await openPermissionPage('microphone');
    if (!isCurrent()) return;
    if (opened) toast.info(t('chat.composer.voiceNeedPermission'));
    else awaitingMicPermission.current?.();
  }, [speechActive, speech.stop, startDictation]);

  // 输入框高度由 ComposerEditor 的 scroller 驱动（min-h-13 / max-h-37.5）；
  // 提示词标记是内联 widget，随内容自然滚动 / 换行，无需手动同步偏移。

  // Cancel picker on unmount
  useEffect(() => {
    return () => { cancelElementPicker(); };
  }, []);

  // Cancel picker on Esc key (sidepanel has focus, not the page)
  useEffect(() => {
    if (!isPicking) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancelElementPicker();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isPicking]);

  // 只挂了提示词、一个字没打也算可发——提示词本身就是这一轮的请求。
  const canSend = stripAttachmentTokens(value).trim().length > 0 || selectedPrompts.length > 0 || attachments.length > 0;
  // Keep Stop available while the user drafts a follow-up.
  const canStop = isAgentRunning || agentBusy;
  const showStop = canStop;

  // Recorder integration. The captured session lands in attachments via
  // the channel subscription in useComposerAttachments — NOT via
  // `recorder.stop()`'s return value. handleSend just needs to await stop()
  // so any in-flight session delivery completes before we read attachments.
  const recorder = useRecorder(recordingComposer);

  // 保存任务与聊天发送共用附件队列，录制完成后再读取同步副本。
  async function finishAttachments(isCurrent = () => true) {
    await waitForIntake();
    if (isCurrent() && recorder.isOwnerNow()) {
      if (getAttachments().length >= MAX_ATTACHMENT_COUNT) {
        throw new Error(t('chat.composer.maxAttachments', [MAX_ATTACHMENT_COUNT]));
      }
      await recorder.stop();
    }
    return getAttachments();
  }

  const snapshotDraft = useCallback((outgoingText: string, outgoing: Attachment[]): TaskContent => {
    const { text, skillsToSend, promptsToSend, references } = composeInstruction(outgoingText, skills, promptNames, [], bindingsRef.current, selectedPromptsRef.current);
    return {
      instruction: text,
      attachments: outgoing.length ? outgoing : undefined,
      selectedSkills: skillsToSend.length ? skillsToSend : undefined,
      slashPrompts: promptsToSend.length ? promptsToSend : undefined,
      composerDisplay: composerSnapshot(outgoingText, references, outgoing, savedIds) ?? { text: outgoingText, references: [] },
    };
  }, [skills, promptNames, savedIds]);

  const changeListener = useRef(onDraftChange);
  useLayoutEffect(() => { changeListener.current = onDraftChange; }, [onDraftChange]);
  useEffect(() => {
    changeListener.current?.(snapshotDraft(value, attachments));
  }, [snapshotDraft, value, bindings, attachments]);

  useImperativeHandle(readDraft, () => async () => {
    await editorRef.current?.pendingPaste();
    const outgoing = await finishAttachments();
    return snapshotDraft(valueRef.current, outgoing);

  });

  /** `delivery`：任务运行中发送时的交付方式；空闲时不传。 */
  const handleSend = async (delivery?: FollowUpDelivery) => {
    if (!onSend) return;
    if (isDispatchingRef.current || sendingDictationRef.current) return;
    const dispatchSessionId = sessionIdRef.current;
    const pending = editorRef.current?.pendingPaste();
    if (pending) {
      await pending;
      if (dispatchSessionId !== sessionIdRef.current || isDispatchingRef.current || sendingDictationRef.current) return;
    }
    if (!stripAttachmentTokens(valueRef.current).trim() && !selectedPrompts.length && !getAttachments().length) return;
    const stopDictationForSubmit = async () => {
      polishRequestRef.current++;
      if (dictationRef.current) {
        const micRequest = micRequestRef.current;
        sendingDictationRef.current = true;
        try {
          await speech.stop();
          return micRequest === micRequestRef.current && dispatchSessionId === sessionIdRef.current;
        } finally {
          sendingDictationRef.current = false;
        }
      }
      micRequestRef.current++;
      awaitingMicPermission.current?.();
      return true;
    };

    // 句首或已绑定的内置系统指令在发送管线最前端拦截，绝不作为普通对话消息发给大模型；
    // 且不依赖已选模型，无模型时 `/new` / `/exit` 照常可用。
    const resolvePendingCommand = ():
      | { status: 'none' }
      | { status: 'blocked'; name: SystemCommandName }
      | { status: 'run'; command: ParsedSystemCommand } => {
      const currentText = valueRef.current;
      const freshSkillTokenCount = findSkillTokens(currentText, skills, promptNames, bindingsRef.current).length;
      const hasExtraContent = hasSystemCommandExtraContent(currentText, freshSkillTokenCount);
      const activeCommands = !initialDraft ? activeCommandBindings(currentText, selectedCommandsRef.current) : [];
      if (activeCommands.length > 0) {
        const primary = activeCommands[0];
        const remainingText = stripSkillTokens(currentText, activeCommands).trim();
        const hasOtherItems = activeCommands.length > 1 || hasExtraContent;
        if (primary.name === 'compact') {
          if (hasOtherItems) return { status: 'blocked', name: primary.name };
          return { status: 'run', command: { name: 'compact', args: remainingText } };
        }
        if (remainingText.length > 0 || hasOtherItems) return { status: 'blocked', name: primary.name };
        return { status: 'run', command: { name: primary.name, args: '' } };
      }
      const parsedCommand = parseSystemCommand(currentText, { initialDraft: Boolean(initialDraft), hasExtraContent });
      return parsedCommand ? { status: 'run', command: parsedCommand } : { status: 'none' };
    };

    const initialCommand = resolvePendingCommand();
    if (initialCommand.status === 'blocked') {
      toast.warning(t('chat.commands.extraContentUnsupported', [initialCommand.name]));
      return;
    }
    if (initialCommand.status === 'run') {
      if (!(await stopDictationForSubmit())) return;
      // 停止听写期间可能落入最终转写文本或被用户改动，重新校验后再执行。
      const latestCommand = resolvePendingCommand();
      if (latestCommand.status === 'blocked') {
        toast.warning(t('chat.commands.extraContentUnsupported', [latestCommand.name]));
        return;
      }
      if (latestCommand.status === 'run') {
        executeSystemCommand(latestCommand.command);
      }
      return;
    }
    // 没选模型 → 引导去选；选了但已失效（下架 / 凭据被删）→ 说明原因并让用户重选。
    // 在这里拦住，用户输入的文案就还留在输入框里，不会因为后台 throw 而白打一遍。
    if (!currentModel || !modelUsable) {
      toast.error(currentModel ? t('errors.modelUnavailable') : t('chat.composer.needModel'), {
        action: onOpenSettings ? { label: t('chat.composer.goToSettings'), onClick: () => onOpenSettings() } : undefined,
      });
      return;
    }

    if (!(await stopDictationForSubmit())) return;
    const paste = editorRef.current?.pendingPaste();
    if (paste) {
      await paste;
      if (dispatchSessionId !== sessionIdRef.current || isDispatchingRef.current || sendingDictationRef.current) return;
    }
    const outgoingText = valueRef.current;

    const { text, skillsToSend, promptsToSend, references } = composeInstruction(outgoingText, skills, promptNames, [], bindingsRef.current, selectedPromptsRef.current);

    imageEdit.current?.abort();
    libraryDraftGeneration.current++;
    isDispatchingRef.current = true;
    setIsDispatching(true);
    setTabMenu(null);
    // 作废在途的提示词选中。只靠 stillCurrent() 里那个 isDispatchingRef 快照不够：
    // 一整轮发送完全可能在选中的 await 窗口内起止（gatherTemplateVars 要注入页面脚本、
    // 读剪贴板，比一次纯文本发送慢得多），等选中落定时该标志已经变回 false，那条被
    // 放弃的提示词就会重新挂上，抹掉用户已经在写的下一条消息并抢走焦点。
    slashPromptSeqRef.current++;

    try {
      if (skillsToSend.length) {
        try { await resolveSelectedSkills(skillsToSend); }
        catch (error) { toast.error(error instanceof Error ? error.message : t('chat.composer.skillUnavailable')); return; }
      }
      // 等此前接受的文件全部读完落进附件，否则刚选完文件就发送会漏掉它们。
      // 上锁之后不再接受新文件（见 ingestFiles），所以队尾就是最后一批。
      const outgoing = await finishAttachments(() => sessionIdRef.current === dispatchSessionId).catch(error => {
        toast.error(error instanceof Error ? error.message : String(error));
        return undefined;
      });
      if (!outgoing) return;
      if (sessionIdRef.current !== dispatchSessionId) return;
      if (!supportsImage && outgoing.some((attachment) => attachment.type === 'image')) {
        toast.warning(t('chat.composer.modelNoImage'));
        return;
      }
      const composerDisplay = composerSnapshot(outgoingText, references, outgoing, attachmentIds.current);
      const result = await onSend(text, outgoing.length > 0 ? outgoing : undefined, dispatchSessionId, promptsToSend.length ? promptsToSend : undefined, approvalPending ? 'queue' : delivery, skillsToSend.length ? skillsToSend : undefined, composerDisplay);
      if (result.status !== 'dispatched') {
        const failure = result.tabFailure;
        if (failure && sessionIdRef.current === dispatchSessionId) {
          const reason = failure.reason === 'closed' ? t('chat.composer.tabClosed')
            : failure.reason === 'navigated' ? t('chat.composer.tabChanged')
              : failure.reason === 'unreadable' ? t('chat.composer.tabUnavailable')
                : failure.reason === 'budget' ? t('chat.composer.tabBudget') : t('chat.composer.tabReadFailed');
          setTabFailures(Object.fromEntries(failure.ids.map((id) => [id, reason])));
          toast.error(t('chat.composer.tabSendBlocked', [reason]), {
            action: {
              label: t('chat.composer.removeFailedTabReferences'),
              onClick: () => {
                const editor = editorRef.current;
                if (!editor || isDispatchingRef.current || sessionIdRef.current !== dispatchSessionId) return;
                const draft = editor.getValue();
                const failedIds = new Set(failure.ids);
                const failed = findTabReferences(draft).filter(({ ref }) => failedIds.has(ref.id));
                if (!failed.length) return;
                editor.deleteRanges(failed.map(({ from, to }) => ({ from, to: to + Number(draft[to] === ' ') })));
                setTabFailures((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => !failedIds.has(id))));
              },
            },
          });
        }
        return;
      }
      setTabFailures({});
      filePreviews.remove(outgoing);
      void releaseFolderUploads(outgoing);
      // 新对话首发：session_created 广播把 sessionId 从 null 换成本轮创建的 id。
      // 带 Skill 时要等后台 ack 才返回，广播早已落地——这属于本轮发送自身，
      // 不是「用户切了会话」，仍要清空输入框。
      const landedSessionId = result.sessionId ?? dispatchSessionId;
      if (sessionIdRef.current !== dispatchSessionId && sessionIdRef.current !== landedSessionId) return;

      setValue('');
      void releaseFolderUploads([...removedPastes.current.values()]);
      removedPastes.current.clear();
      pastedAttachmentIds.current.clear();
      updateAttachments(() => []);
      setSlashToken(null);
      setHistoryIndex(null);
      setDraft(undefined);
    } finally {
      isDispatchingRef.current = false;
      setIsDispatching(false);
    }
  };

  // 会话切换保留当前草稿及已选提示词，只作废尚未落定的提示词读取和语音结果。
  useEffect(() => {
    setHistoryIndex(null);
    setDraft(undefined);
    setSlashToken(null);
    slashPromptSeqRef.current++;
    interimSuffixRef.current = '';
    dictationRef.current = null;
    polishRequestRef.current++;
    speech.reset();
    return () => {
      micRequestRef.current++;
      polishRequestRef.current++;
      awaitingMicPermission.current?.();
    };
  }, [sessionId, speech.reset]);

  /** ComposerEditor 的 keydown 代理：返回 true 表示已消费（CM 不再接手）。 */
  const handleReferenceKeyDown = (e: globalThis.KeyboardEvent, fromComposer = false): boolean => {
    if (!tabMenu || e.isComposing || e.keyCode === 229) return false;
    if (e.key === 'Escape') {
      setTabMenu(null);
      editorRef.current?.focus();
      return true;
    }
    const count = selectableTabs.length + visibleHistory.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
      const next = stepPickerChoice(activeReferenceChoice, count, e.key === 'ArrowDown');
      setActiveReferenceChoice(next);
      if (!fromComposer || next === null) referenceSearchRef.current?.focus({ preventScroll: true });
      return true;
    }
    if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
    if (historyPending) return true;
    if (activeReferenceChoice === null) {
      // After inserting a tab the picker stays open for more selections.
      // A collapsed range means there is no unfinished @ query to complete.
      return !fromComposer || tabMenu.from !== tabMenu.to;
    }
    const tab = selectableTabs[activeReferenceChoice];
    const history = visibleHistory[activeReferenceChoice - selectableTabs.length];
    if (tab) {
      insertTabs([tab]);
      setTabMenu(null);
    }
    else if (history) void insertHistory(history.id);
    return true;
  };

  const handleSlashMenuKeyDown = (e: globalThis.KeyboardEvent, fromComposer: boolean): boolean => {
    if (!isSlashMenuVisible || e.isComposing || e.keyCode === 229) return false;
    if (e.key === 'Escape') {
      dismissSlashMenu();
      if (!fromComposer) editorRef.current?.focus();
      return true;
    }
    if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const next = stepPickerChoice(selectedPromptIndex, slashItems.length, e.key === 'ArrowDown');
      setSelectedPromptIndex(next);
      if (!fromComposer || next === null) slashSearchRef.current?.focus({ preventScroll: true });
      return true;
    }
    if (e.key !== 'Enter') return false;
    const target = selectedPromptIndex === null ? undefined : slashItems[selectedPromptIndex];
    if (target?.kind === 'command') handleSystemCommandSelect(target.command);
    if (target?.kind === 'prompt') void handlePromptSelect(target.prompt);
    if (target?.kind === 'skill') handleSkillSelect(target.skill);
    return !fromComposer || slashItems.length > 0;
  };

  const handleKeyDown = (e: globalThis.KeyboardEvent): boolean => {
    // Don't intercept anything while the IME is composing (e.g. Chinese pinyin).
    if (e.isComposing || e.keyCode === 229) return false;
    if (handleReferenceKeyDown(e, true)) return true;

    if (isSlashMenuVisible && e.key === 'Tab' && !e.shiftKey && slashSearchRef.current) {
      slashSearchRef.current.focus();
      return true;
    }
    if (handleSlashMenuKeyDown(e, true)) return true;
    const editor = editorRef.current;
    if (visibleSuggestion && sessionId && onConsumeFollowUp && editor?.canAcceptSuggestion() && freeSlots() === MAX_ATTACHMENT_COUNT &&
        !e.defaultPrevented && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey &&
        (e.key === 'Tab' || e.key === 'Escape')) {
      const accept = e.key === 'Tab';
      if (e.repeat) return true;
      // Tab is a local editing gesture; subsequent keystrokes must follow the inserted question.
      if (accept) editor.replaceRange(0, 0, visibleSuggestion.text);
      void onConsumeFollowUp(sessionId, visibleSuggestion.sourceEntryId, accept ? 'accept' : 'dismiss');
      return true;
    }
    if (initialDraft && e.key === 'Enter') {
      const editor = editorRef.current;
      if (editor) {
        const { start, end } = editor.getSelection();
        editor.replaceRange(start, end, '\n');
      }
      return true;
    }


    // ↑ / ↓ navigate previously sent user messages, but only when the caret
    // is at the absolute start (↑) or end (↓) of the composer, so multi-line
    // editing is never disturbed.
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !isSlashMenuVisible && userHistory && userHistory.length > 0) {
      const editor = editorRef.current;
      if (editor) {
        const sel = editor.getSelection();
        const len = editor.getValue().length;
        const moveCursor = (where: 'start' | 'end') => {
          requestAnimationFrame(() => {
            const el = editorRef.current;
            if (!el) return;
            const pos = where === 'end' ? el.getValue().length : 0;
            el.setSelectionRange(pos, pos);
          });
        };

        // 翻历史只换文本，不动挂着的提示词：「这一轮带什么指令」与「这一轮说什么话」
        // 是两件事。外部 `fill()` 同理。
        if (e.key === 'ArrowUp' && sel.start === 0 && sel.end === 0) {
          if (historyIndex === null) {
            setDraft(composer);
            const last = userHistory.length - 1;
            setHistoryIndex(last);
            setComposer({ value: userHistory[last], bindings: [], selectedPrompts: [], selectedCommands: [] });
            moveCursor('start');
            return true;
          }
          if (historyIndex > 0) {
            const next = historyIndex - 1;
            setHistoryIndex(next);
            setComposer({ value: userHistory[next], bindings: [], selectedPrompts: [], selectedCommands: [] });
            moveCursor('start');
            return true;
          }
          // Already at oldest entry — fall through.
        }

        if (e.key === 'ArrowDown' && historyIndex !== null && sel.start === len && sel.end === len) {
          if (historyIndex < userHistory.length - 1) {
            const next = historyIndex + 1;
            setHistoryIndex(next);
            setComposer({ value: userHistory[next], bindings: [], selectedPrompts: [], selectedCommands: [] });
          } else {
            setHistoryIndex(null);
            setComposer(draft ?? { value: '', bindings: [], selectedPrompts: [], selectedCommands: [] });
          }
          moveCursor('end');
          return true;
        }
      }
    }

    if (e.key === 'Enter' && e.shiftKey && !e.altKey &&
      (applePlatform ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) {
      // 斜杠菜单开着时不发：`/xxx` 还没选成提示词，原样发出去不是用户想要的
      if (!e.repeat && !isDispatching && !isSlashMenuVisible) void handleSend(isAgentRunning ? 'steer' : undefined);
      return true;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (!e.repeat && !isDispatching) void handleSend(isAgentRunning ? 'queue' : undefined);
      return true;
    }
    return false;
  };

  // 编辑一条排队消息：从后台取回完整内容并入输入框（已有内容时换行追加、附件合并）。
  // 取回即移出队列，所以凡是并不进来的情况都要在取回之前拦下。
  const editingQueuedRef = useRef(false);
  type TakenPrompt = Extract<QueueTakeResult, { status: 'taken' }>['prompt'];
  const deferredEdits = useRef(new Map<string, TakenPrompt[]>());
  const handleEditQueued = async (item: QueuedPromptView) => {
    // 连点时第二次会拿到同一份取回结果，内容就会被并进来两遍
    if (isDispatchingRef.current || editingQueuedRef.current || !onTakeQueued) return;
    if (item.attachmentCount > freeSlots()) {
      toast.warning(t('chat.composer.maxAttachments', [MAX_ATTACHMENT_COUNT]));
      return;
    }
    const owner = sessionIdRef.current;
    editingQueuedRef.current = true;
    let result: QueueTakeResult;
    try {
      result = await onTakeQueued(item.id);
    } finally {
      editingQueuedRef.current = false;
    }
    if (result.status !== 'taken') {
      toast.error(result.status === 'gone' ? t('errors.queuedMessageGone') : t('chat.session.notConnected'));
      return;
    }
    if (owner && owner !== sessionIdRef.current) {
      deferredEdits.current.set(owner, [...deferredEdits.current.get(owner) ?? [], result.prompt]);
      return;
    }
    restoreQueuedPrompt(result.prompt);
  };
  const restoreQueuedPrompt = (taken: TakenPrompt) => {
    const existing = new Set(docSkills.map((s) => s.filePath));
    const appendedSkills = (taken.selectedSkills ?? []).filter(s => !existing.has(s.filePath));
    const skillSuffix = appendedSkills.map((s) => `/${s.name}`)
      .join(' ');
    // 提示词胶囊的 token 也要回填进文档，否则正文挂上了却没有胶囊可见。
    const suffix = [...(taken.slashPrompts ?? []).map((p) => `/${p.name}`), skillSuffix].filter(Boolean).join(' ');
    const restored = canDraftImagesRef.current
      ? taken.attachments
      : taken.attachments.filter((att) => att.type !== 'image');
    const remapped = new Map<string, string>();
    const queuedByType = Map.groupBy(taken.attachments, ({ type }) => type);
    taken.composerDisplay?.attachments?.forEach(({ id, type }) => {
      const att = queuedByType.get(type)?.shift();
      if (att?.type !== type || !restored.includes(att)) return;
      const newId = crypto.randomUUID();
      attachmentIds.current.set(att, newId);
      remapped.set(id, attachmentToken(newId));
    });
    setComposer(prev => {
      const display = taken.composerDisplay;
      const request = display ? describeAttachmentTokens(display.text, remapped) : splitTabReferenceContext(taken.text).request;
      const base = request ? (prev.value.trim() ? `${prev.value}\n` : '') : prev.value;
      const separator = !display && suffix && (request || base) && !/\s$/.test(request || base) ? ' ' : '';
      const text = display ? request : request + separator + suffix;
      const restored = restoreSkillBindings(text, display ? taken.selectedSkills : appendedSkills, display);
      const queuedPrompts = restorePromptBindings(text, taken.slashPrompts, display);
      const shift = <T extends SkillToken | PromptBinding>(token: T) => ({
        ...token, from: base.length + token.from, to: base.length + token.to,
      });
      return {
        value: base + text,
        bindings: [...prev.bindings, ...restored.map(shift)],
        selectedPrompts: [...prev.selectedPrompts, ...queuedPrompts.map(shift)],
        selectedCommands: prev.selectedCommands,
      };
    });
    setHistoryIndex(null);
    if (taken.slashPrompts?.length) slashPromptSeqRef.current++;
    if (restored.length < taken.attachments.length) toast.info(t('chat.composer.imageStripped'));
    if (restored.length > 0) updateAttachments((prev) => [...prev, ...restored]);
    focusCaretAtEnd();
  };

  useEffect(() => {
    if (!sessionId) return;
    const pending = deferredEdits.current.get(sessionId);
    deferredEdits.current.delete(sessionId);
    pending?.forEach(restoreQueuedPrompt);
  }, [sessionId]);

  // 任务运行中按 Esc 停止（与 Claude / Codex 一致）：输入框有内容时停止键让位给发送键，靠它停。
  // 挂在 footer 上，焦点在输入区任一控件（工具栏、排队列表）都生效。不接手的情况：
  // 已被处理过的（斜杠菜单关菜单、Radix 弹层关闭都会 preventDefault）、从门户弹层冒泡上来的、
  // 输入法组字中、拾取元素中（document 上的监听负责取消拾取）。
  const handleFooterKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.defaultPrevented) return;
    if (!(e.target instanceof HTMLElement) || !e.currentTarget.contains(e.target)) return;
    const sendFocused = e.target.hasAttribute('data-composer-send');
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      if (e.key === 'Enter' && sendFocused) e.preventDefault();
      return;
    }
    if (e.key === 'Escape' && canStop && !isPicking) {
      e.preventDefault();
      onCancel?.();
    }
    if (e.key === 'Enter' && (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) &&
        sendFocused) {
      // Chromium can activate a focused button even when Enter has modifiers.
      e.preventDefault();
      if (isComposerLineBreak(e.nativeEvent)) {
        editorRef.current?.insertLineBreak();
      } else {
        handleKeyDown(e.nativeEvent);
      }
    }
  };

  const handleEditorUpdate = (text: string, caret: number, userTyped: boolean, bindings: readonly SkillToken[], selectedPrompts: readonly PromptBinding[], selectedCommands: readonly SystemCommandBinding[], historyAction?: 'undo' | 'redo') => {
    if (text !== valueRef.current) {
      if (dictationRef.current) dictationRef.current.edited = true;
      interimSuffixRef.current = '';
      polishRequestRef.current++;
      valueRef.current = text;
    }
    bindingsRef.current = bindings;
    if (selectedPrompts.length < selectedPromptsRef.current.length) slashPromptSeqRef.current++;
    selectedPromptsRef.current = selectedPrompts;
    selectedCommandsRef.current = selectedCommands;
    setComposer({ value: text, bindings, selectedPrompts, selectedCommands });
    const activeIds = new Set(findAttachmentTokens(text).map(({ id }) => id));
    const removed = getAttachments().filter((att) => {
      const id = attachmentIds.current.get(att);
      return id && previousAttachmentTokens.current.has(id) && !activeIds.has(id);
    });
    previousAttachmentTokens.current = activeIds;
    if (removed.length) {
      filePreviews.remove(removed);
      const removedAttachments = new Set(removed);
      const released = removed.filter((attachment) => {
        const id = attachmentIds.current.get(attachment)!;
        const restorable = pastedAttachmentIds.current.delete(id) || attachment.librarySource;
        if (!restorable || !userTyped || isDispatchingRef.current) return true;
        removedPastes.current.set(id, attachment);
        return false;
      });
      if (userTyped && !isDispatchingRef.current) {
        void releaseFolderUploads(released);
      }
      updateAttachments((prev) => prev.filter((att) => !removedAttachments.has(att)));
    }
    if (historyAction) {
      const restored: Attachment[] = [];
      const slots = freeSlots();
      for (const [id, attachment] of removedPastes.current) {
        if (!activeIds.has(id)) continue;
        removedPastes.current.delete(id);
        if (restored.length >= slots || (attachment.type === 'image' && !canDraftImagesRef.current)) {
          void releaseFolderUploads([attachment]);
        } else {
          if (!attachment.librarySource) pastedAttachmentIds.current.add(id);
          restored.push(attachment);
        }
      }
      if (restored.length) updateAttachments(prev => restoreAttachmentOrder(prev, restored, activeIds, attachmentIds.current));
    }
    // 同一次撤销可能既移除又恢复引用，先取回当前需要的附件再淘汰旧项。
    if (removed.some(attachment => attachment.librarySource)) {
      void trimLibraryHistory(removedPastes.current, attachmentIds.current);
    }
    if (userTyped) {
      const mention = /(?:^|[^a-zA-Z0-9_@])@([^@\s⟦⟧]*)$/u.exec(text.slice(0, caret));
      setTabMenu(mention ? { from: caret - mention[1].length - 1, to: caret, query: mention[1] } : null);
      setActiveReferenceChoice(mention ? 0 : null);
    }
    if (userTyped) slashDismissed.current = false;
    if (!slashDismissed.current) setSlashToken(findSlashToken(text, caret, menuTokens(text)));
    // Manual edits exit history mode — the new content becomes the draft.
    if (userTyped && historyIndex !== null) setHistoryIndex(null);
  };

  /** 聚焦输入框并把光标移到末尾。value 是受控的，得等这一次提交渲染完再设光标。 */
  const focusCaretAtEnd = useCallback(() => {
    requestAnimationFrame(() => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      const end = el.getValue().length;
      el.setSelectionRange(end, end);
    });
  }, []);

  // 由外部（欢迎页示例卡片）填入文本并聚焦，不夺走输入框对 value 的所有权。
  const fill = useCallback((text: string) => {
    setValue(text);
    setSlashToken(findSlashToken(text, text.length, menuTokens(text)));
    setHistoryIndex(null);
    // 等 value 提交后再聚焦并把光标移到末尾，方便用户接着改。
    focusCaretAtEnd();
  }, [focusCaretAtEnd, menuTokens]);

  // 内联 pill 依赖已安装索引，挂载即扫一次；菜单打开时再刷（用户可能在别处导入过 Skill）。
  useEffect(() => {
    scanPrompts().then(setPrompts).catch(() => setPrompts([]));
    scanSkillIndex().then(setSkills).catch(() => setSkills([]));
  }, []);
  useEffect(() => {
    if (!menuOpen) return;
    scanPrompts().then(setPrompts).catch(() => setPrompts([]));
    scanSkillIndex().then(setSkills).catch(() => setSkills([]));
  }, [menuOpen]);

  const newCmdDesc = t('chat.commands.new.description');
  const clearCmdDesc = t('chat.commands.clear.description');
  const compactCmdDesc = t('chat.commands.compact.description');
  const pruneCmdDesc = t('chat.commands.prune.description');
  const exitCmdDesc = t('chat.commands.exit.description');
  const systemCommandDescriptions = useMemo<Readonly<Record<SystemCommandName, string>>>(() => ({
    new: newCmdDesc,
    clear: clearCmdDesc,
    compact: compactCmdDesc,
    prune: pruneCmdDesc,
    exit: exitCmdDesc,
  }), [newCmdDesc, clearCmdDesc, compactCmdDesc, pruneCmdDesc, exitCmdDesc]);
  const systemCommandDescription = useCallback(
    (name: SystemCommandName): string => systemCommandDescriptions[name],
    [systemCommandDescriptions],
  );

  const executeSystemCommand = (parsed: ParsedSystemCommand) => {
    const busy = Boolean(agentBusy || isAgentRunning || isDispatching);
    const closeSlashMenu = () => {
      setSlashToken(null);
      setSlashSearch(null);
      setSelectedPromptIndex(null);
      slashDismissed.current = false;
    };
    const clearComposer = () => {
      setValue('');
      closeSlashMenu();
    };

    switch (parsed.name) {
      case 'new':
        clearComposer();
        onNewChat?.();
        focusCaretAtEnd();
        return;
      case 'clear':
        if (busy) {
          closeSlashMenu();
          toast.error(t('errors.cannotClearWhileBusy'));
          return;
        }
        clearComposer();
        if (!sessionId) {
          toast.info(t('chat.commands.clear.empty'));
          focusCaretAtEnd();
          return;
        }
        onClearSession?.();
        focusCaretAtEnd();
        return;
      case 'compact':
        if (busy) {
          closeSlashMenu();
          toast.error(t('errors.compactionBusy'));
          return;
        }
        clearComposer();
        if (!sessionId) {
          toast.info(t('errors.compactionNothingToCompact'));
          return;
        }
        onCompact?.({
          strategy: 'full',
          ...(parsed.args ? { focus: parsed.args } : {}),
          explicit: true,
        });
        return;
      case 'prune':
        if (busy) {
          closeSlashMenu();
          toast.error(t('errors.compactionBusy'));
          return;
        }
        clearComposer();
        if (!sessionId) {
          toast.info(t('errors.pruneNothingToPrune'));
          return;
        }
        onCompact?.({ strategy: 'light', explicit: true });
        return;
      case 'exit':
        clearComposer();
        onExitSidePanel?.();
        return;
    }
  };

  const handleSystemCommandSelect = (command: SystemCommand) => {
    if (isDispatchingRef.current) return;
    // 在输入框插入显式绑定的绿色内联指令胶囊（可悬停点 × 移除），回车或点击发送后再真正执行。
    const editor = editorRef.current;
    if (editor) {
      const range = slashToken ?? { from: 0, to: editor.getValue().length };
      editor.insertCommand(range, command.name);
    } else {
      const insert = `/${command.name} `;
      setComposer(prev => ({
        ...prev,
        value: insert,
        selectedCommands: [{ name: command.name, from: 0, to: command.name.length + 1, explicit: true }],
      }));
      focusCaretAtEnd();
    }
    setSlashToken(null);
    setSlashSearch(null);
    setSelectedPromptIndex(null);
    slashDismissed.current = true;
  };

  // Filter system commands, prompts, and skills by typed search (after '/')
  const slashFilter = (slashSearch ?? slashToken?.filter ?? '').trim().toLowerCase();
  const hasComposerExtraContent = Boolean(
    selectedCommands.length
    || selectedPrompts.length
    || attachments.length
    || pendingOffice.length
    || docTokens.length
    || findTabReferences(value).length
    || findQuoteTokens(value).length,
  );
  const showSystemCommands = canShowSystemCommands({
    initialDraft: Boolean(initialDraft),
    slashToken,
    slashSearch,
    value,
    hasExtraContent: hasComposerExtraContent,
  });
  const filteredCommands = showSystemCommands
    ? filterSystemCommands(slashFilter, systemCommandDescription)
    : [];
  const filteredPrompts = slashFilter
    ? prompts.filter((p) => p.name.toLowerCase().includes(slashFilter) || p.description.toLowerCase().includes(slashFilter))
    : prompts;
  const filteredSkills = slashFilter
    ? skills.filter((s) => s.name.toLowerCase().includes(slashFilter) || s.description.toLowerCase().includes(slashFilter))
    : skills;
  const slashItems = [
    ...filteredCommands.map((command) => ({ kind: 'command' as const, command })),
    ...filteredPrompts.map((prompt) => ({ kind: 'prompt' as const, prompt })),
    ...filteredSkills.map((skill) => ({ kind: 'skill' as const, skill })),
  ];

  // Menu hides when the user has typed a search term that matches nothing —
  // in that case Enter falls through to send the literal `/xxx` text.
  // When the search is empty we keep the menu open even if there are no
  // prompts at all, so the user sees the "no prompts yet" empty state.
  const isSlashMenuVisible = menuOpen && (slashSearch !== null || slashFilter === '' || slashItems.length > 0);
  const canUseFollowUp = !initialDraft && !value && !attachments.length && !pendingOffice.length && !selectedPrompts.length &&
    !tabMenuOpen && !isSlashMenuVisible && !isPicking && !isDispatching && !agentBusy && !queue.length && !recorder.isOwner;
  const visibleSuggestion = canUseFollowUp ? followUpSuggestion : null;

  const menuClass = MENU_CLASS + (initialDraft ? ' top-full mt-1' : ' bottom-full mb-7');
  // 表单弹窗在 document 捕获阶段处理 Escape，先让当前输入框关闭自己的菜单。
  useEffect(() => {
    if (!initialDraft || (!tabMenuOpen && !isSlashMenuVisible)) return;
    const closePicker = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      const target = event.target;
      if (!(target instanceof Node) || !tabTriggerRef.current?.closest('footer')?.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      setTabMenu(null);
      dismissSlashMenu();
      editorRef.current?.focus();
    };
    window.addEventListener('keydown', closePicker, true);
    return () => window.removeEventListener('keydown', closePicker, true);
  }, [initialDraft, tabMenuOpen, isSlashMenuVisible, dismissSlashMenu]);

  useEffect(() => {
    if (!isSlashMenuVisible) return;
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !slashMenuRef.current?.contains(event.target)
        && !slashTriggerRef.current?.contains(event.target)) dismissSlashMenu();
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    return () => document.removeEventListener('pointerdown', dismissOutside, true);
  }, [isSlashMenuVisible, dismissSlashMenu]);
  useEffect(() => {
    if (!menuOpen) setSlashSearch(null);
  }, [menuOpen]);

  // Clamp the highlighted index whenever the visible list changes.
  useEffect(() => {
    setSelectedPromptIndex((i) => i === null || !slashItems.length ? null : Math.min(i, slashItems.length - 1));
  }, [slashItems.length]);

  const handleSkillSelect = (skill: SkillMeta) => {
    if (isDispatchingRef.current) return;
    const editor = editorRef.current;
    const token = slashToken;
    const already = docSkills.some((s) => s.filePath === skill.filePath);
    if (editor && token) {
      // 重复引用不再插第二枚 pill（resolveSelectedSkills 拒重复），只清掉筛选词。
      const after = value[token.to];
      const prevChar = token.from > 0 ? value[token.from - 1] : undefined;
      const lead = prevChar !== undefined && !/\s/.test(prevChar) ? ' ' : '';
      const insert = already ? '' : `${lead}/${skill.name}${after !== undefined && /\s/.test(after) ? '' : ' '}`;
      const from = token.from + lead.length;
      editor.replaceRange(token.from, token.to, insert, already ? [] : [
        { name: skill.name, filePath: skill.filePath, from, to: from + skill.name.length + 1, explicit: true },
      ]);
    } else if (editor && !already) {
      const end = editor.getValue().length;
      const lead = end && !/\s$/.test(editor.getValue()) ? ' ' : '';
      const from = end + lead.length;
      editor.replaceRange(end, end, `${lead}/${skill.name} `, [
        { name: skill.name, filePath: skill.filePath, from, to: from + skill.name.length + 1, explicit: true },
      ]);
    }
    setSlashToken(null);
    editor?.focus();
  };

  // Reset highlight to the top whenever the menu (re)opens.
  const isSlashInlineSearch = slashSearch === null;
  useEffect(() => {
    if (isSlashMenuVisible && isSlashInlineSearch) setSelectedPromptIndex(0);
  }, [isSlashMenuVisible, isSlashInlineSearch]);

  // Keep the highlighted item in view when navigating with the keyboard.
  useEffect(() => {
    if (!isSlashMenuVisible || selectedPromptIndex === null) return;
    const el = slashMenuRef.current?.querySelector<HTMLElement>(`[data-prompt-index="${selectedPromptIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedPromptIndex, isSlashMenuVisible]);

  const restorePastedPrompts = async (text: string, names: readonly string[]): Promise<SlashPrompt[]> => {
    const selected = [...new Set(names)].flatMap(name => {
      const matches = prompts.filter(prompt => prompt.name === name);
      return matches.length === 1 && findPromptTokens(text, [name]).length ? matches : [];
    });
    if (!selected.length || isDispatchingRef.current) return [];
    const session = sessionIdRef.current;
    const seq = slashPromptSeqRef.current;
    try {
      const vars = await gatherTemplateVars();
      const restored = await Promise.allSettled(selected.map(prompt => selectPrompt(prompt, async () => vars)));
      if (sessionIdRef.current !== session || slashPromptSeqRef.current !== seq || isDispatchingRef.current) return [];
      return restored.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    } catch {
      return [];
    }
  };

  const handlePromptSelect = async (prompt: PromptMeta) => {
    if (isDispatchingRef.current) return;
    const seq = ++slashPromptSeqRef.current;
    const selectedSessionId = sessionIdRef.current;
    // 选中那一刻输入框里的内容（就是用来筛选的 `/xxx`）。落定时按它剥前缀，
    // 等待期间接着敲进去的话必须原样留下。
    const queryAtSelect = value;
    const tokenAtSelect = slashToken;
    // 结果落定时仍是同一个会话、且没有更晚的选中把它顶掉，才允许写入。
    const stillCurrent = () =>
      !isDispatchingRef.current
      && slashPromptSeqRef.current === seq
      && sessionIdRef.current === selectedSessionId;
    try {
      const selected = await selectPrompt(prompt, gatherTemplateVars);
      const editor = editorRef.current;
      if (!editor || !tokenAtSelect || !stillCurrent()) return;
      editor.insertPrompt(queryAtSelect, tokenAtSelect, selected);
      setSlashToken(null);
    } catch {
      if (stillCurrent()) toast.error(t('chat.composer.readPromptFailed'));
    }
  };

  const handlePickElement = async () => {
    if (isDispatchingRef.current) return;
    if (isPicking) {
      cancelElementPicker();
      return;
    }
    setIsPicking(true);
    try {
      const result = await startElementPicker();
      if (isDispatchingRef.current) return;
      switch (result.status) {
        case 'ok': {
          const att = result.attachment;
          // Deduplicate: same selector + same frameId
          const isDuplicate = getAttachments().some(
            (a) => a.type === 'element' && a.selector === att.selector && a.frameId === att.frameId && a.tabUrl === att.tabUrl && a.frameUrl === att.frameUrl,
          );
          if (isDuplicate) {
            toast.info(t('chat.composer.elementAdded'));
          } else if (freeSlots() <= 0) {
            toast.warning(t('chat.composer.maxAttachments', [MAX_ATTACHMENT_COUNT]));
          } else {
            updateAttachments((prev) => [...prev, att]);
          }
          break;
        }
        case 'cancelled':
          break;
        case 'error':
          if (result.reason === 'unsupported-page') {
            toast.warning(t('chat.composer.elementPickUnsupported'));
          } else if (result.reason === 'navigation') {
            toast.warning(t('chat.composer.elementPickNavigated'));
          } else {
            toast.error(t('chat.composer.elementPickFailed'));
            if (result.message) console.error('[Element Picker]', result.message);
          }
          break;
      }
    } catch (err) {
      toast.error(t('chat.composer.elementPickFailed'));
      console.error('[Element Picker]', err);
    } finally {
      setIsPicking(false);
      editorRef.current?.focus();
    }
  };

  const runImageEdit = async (run: (signal: AbortSignal) => Promise<void>) => {
    if (isDispatchingRef.current) return;
    const session = sessionIdRef.current;
    imageEdit.current?.abort();
    const controller = new AbortController();
    imageEdit.current = controller;
    try {
      await run(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted && sessionIdRef.current === session) {
        toast.error(t('chat.composer.screenshotFailed'));
        console.error('[Image editor]', error);
      }
    } finally {
      controller.abort();
      if (imageEdit.current === controller) imageEdit.current = null;
    }
  };

  function saveImage(signal: AbortSignal, name: string, png: Blob, dismiss?: AbortSignal, switchedFromComposer?: boolean) {
    return new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const source = new File([png], pngFilename(name), { type: 'image/png' });
      function close() {
        signal.removeEventListener('abort', close);
        setImageSave(current => current?.source === source ? undefined : current);
        resolve();
      }
      signal.addEventListener('abort', close, { once: true });
      setImageSave({ source, signal, dismiss, switchedFromComposer, close });
    });
  }

  const applyImageEdit = (
    signal: AbortSignal,
    source: string,
    result: EditorResult,
    original?: ImageAttachment,
  ) => {
    const canApply = original ? canDraftImagesRef.current : supportsImageRef.current;
    if (signal.aborted || isDispatchingRef.current || !canApply) {
      return t('chat.composer.imageEditUnavailable');
    }
    if (original && !getAttachments().includes(original)) {
      return t('chat.composer.imageEditUnavailable');
    }
    if (!original && freeSlots() <= 0) {
      return t('chat.composer.maxAttachments', [MAX_ATTACHMENT_COUNT]);
    }
    const edited = editedAttachment(result.png, original);
    if (!edited) return t('chat.composer.imageEditTooLarge');
    editableImages.current.set(edited, { source, state: result.state });
    if (original) {
      const id = attachmentIds.current.get(original);
      if (id) attachmentIds.current.set(edited, id);
      updateAttachments((prev) => prev.map((att) => att === original ? edited : att));
    } else {
      updateAttachments((prev) => [...prev, edited]);
    }
  };

  const handleScreenshot = (mode: CaptureMode) => {
    if (!supportsImageRef.current) return;
    if (freeSlots() <= 0) {
      toast.warning(t('chat.composer.maxAttachments', [MAX_ATTACHMENT_COUNT]));
      return;
    }
    if (imageEdit.current) {
      toast.info(t('chat.composer.imageEditInProgress'));
      return;
    }
    void runImageEdit(async (signal) => {
      const outcome = await capturePage(mode, signal,
        (source, result) => applyImageEdit(signal, source, result),
        (png, dismiss, switched) => saveImage(signal, t('chat.attachments.screenshot'), png, dismiss, switched));
      if (signal.aborted) return;
      if (outcome === 'interrupted') toast.info(t('chat.composer.screenshotInterrupted'));
      else if (outcome === 'busy') toast.info(t('chat.composer.imageEditInProgress'));
      else if (typeof outcome === 'object' && outcome.kind === 'unsupported') toast.info(t(outcome.reason));
    });
  };

  const handleEditImage = (attachment: Extract<Attachment, { type: 'image' }>) => {
    if (!canDraftImagesRef.current || !getAttachments().includes(attachment)) return;
    if (imageEdit.current) {
      toast.info(t('chat.composer.imageEditInProgress'));
      return;
    }
    const image = editableImages.current.get(attachment) ?? { source: imageAttachmentSrc(attachment) };
    void runImageEdit(async (signal) => {
      // 与任务编辑表单、保存弹窗共用 Radix 的焦点栈。
      const mount = Promise.withResolvers<HTMLElement>();
      const abort = () => mount.reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      setImageMount({ ready: mount.resolve });
      try {
        await editImage(image, {
          mount: await mount.promise,
          name: attachmentName(attachment),
          signal,
          download: saveDownload,
          saveToLibrary: attachment.librarySource ? undefined : png => saveImage(signal, attachmentName(attachment), png),
          onApply: (result) => applyImageEdit(signal, image.source, result, attachment),
        });
      } finally {
        signal.removeEventListener('abort', abort);
        setImageMount(current => current?.ready === mount.resolve ? undefined : current);
      }
    });
  };

  const restorePastedAttachments = async (
    text: string,
    copied: ReadonlyMap<string, CopyableAttachment>,
    apply: (text: string) => boolean,
  ) => {
    const signal = webDropDraft.current?.signal;
    const generation = libraryDraftGeneration.current;
    const isCurrent = () => signal && !signal.aborted && generation === libraryDraftGeneration.current
      && !isDispatchingRef.current;
    if (!signal || !isCurrent()) return;
    const restored = new Map<string, Attachment>();
    const tokens = findAttachmentTokens(text);
    const accepted = new Map<string, string>();
    const unavailable: string[] = [];
    let applied = false;
    try {
      for (const id of new Set(tokens.map((token) => token.id))) {
        if (!isCurrent() || restored.size >= freeSlots()) break;
        const attachment = validateCopiedAttachment(copied.get(id), canDraftImagesRef.current);
        if (!attachment) continue;
        try {
          restored.set(id, attachment.type === 'folder' ? await restoreCopiedFolder(attachment, !!initialDraft, signal) : attachment);
        } catch {
          unavailable.push(copiedAttachmentLabel(attachment));
        }
      }
      if (!isCurrent()) return;
      const slots = Math.max(0, freeSlots());
      for (const [id, attachment] of restored) {
        if (accepted.size >= slots || (attachment.type === 'image' && !canDraftImagesRef.current)) continue;
        const newId = crypto.randomUUID();
        attachmentIds.current.set(attachment, newId);
        accepted.set(id, newId);
      }
      const rich = tokens.reverse().reduce((result, { id, from, to }) => {
        const newId = accepted.get(id);
        const replacement = newId ? attachmentToken(newId) : copiedAttachmentLabel(copied.get(id));
        return result.slice(0, from) + replacement + result.slice(to);
      }, text);
      applied = apply(rich);
      if (applied) {
        if (accepted.size) {
          for (const id of accepted.values()) pastedAttachmentIds.current.add(id);
          updateAttachments((prev) => [...prev, ...Array.from(accepted.keys(), (id) => restored.get(id)!)]);
        }
        for (const name of unavailable) toast.error(t('chat.composer.readFileFailed', [name]));
      }
    } finally {
      void releaseFolderUploads([...restored].flatMap(([id, attachment]) => !applied || !accepted.has(id) ? [attachment] : []));
    }
  };

  const handlePasteImages = (e: ClipboardEvent) => {
    if (isDispatchingRef.current) return;
    const items = e.clipboardData?.items;
    if (!items || items.length === 0) return;

    const pastedFiles: File[] = [];
    let hasPlainText = false;
    for (const item of Array.from(items)) {
      if (item.kind === 'string' && item.type === 'text/plain') {
        hasPlainText = true;
      } else if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f && ((canDraftImages && item.type.startsWith('image/')) || (!initialDraft && isOfficeDocument(f.name)))) {
          pastedFiles.push(f);
        }
      }
    }

    const draft = webDropDraft.current;
    if (pastedFiles.length && draft) ingestFiles(pastedFiles, 'paste', draft.signal, hasPlainText ? 'quiet' : 'notify');
  };

  const addDroppedFiles = (files: readonly File[], folders: readonly string[]) => {
    if (isDispatchingRef.current) return;
    for (const name of folders) toast.error(t('errors.folderUnsupported', [name]));
    const draft = webDropDraft.current;
    if (draft) ingestFiles(files, 'upload', draft.signal);
  };

  // 不传依赖：addDroppedFiles 每次渲染都会换新，句柄跟着重建拿到最新闭包，重建一个小对象的开销可以忽略
  useImperativeHandle(ref, () => ({
    focus: () => editorRef.current?.focus(),
    fill,
    addFiles: addDroppedFiles,
    addWebImages: (urls, unreadable) => {
      if (unreadable) toast.error(t('chat.composer.webImageFailed', [t('chat.attachments.image')]));
      const draft = webDropDraft.current;
      if (draft) ingestWebImages(urls, draft.signal);
    },
    insertLearningDraft: (text) => {
      const editor = editorRef.current;
      if (isDispatchingRef.current || !editor) return false;
      const current = editor.getValue();
      if (!current.trim() || window.confirm(t('settings.pageInteraction.ball.appendLearningDraft'))) {
        editor.replaceRange(current.length, current.length, (current ? '\n\n' : '') + text);
        editor.focus();
      }
      return true;
    },
    insertQuote: (text, source) => {
      if (isDispatchingRef.current || !editorRef.current) return false;
      const editor = editorRef.current;
      const { end } = editor.getSelection();
      editor.replaceRange(end, end, quoteToken(text, source) + ' ');
      editor.focus();
      return true;
    },
  }));

  const uploadAccept = canDraftImages ? `${COMPOSER_IMAGE_EXTENSIONS},${uploadExtensions}` : uploadExtensions;

  const handleLibraryPick = async (picks: LibraryPick[]) => {
    const signal = webDropDraft.current?.signal;
    const editor = editorRef.current;
    const generation = libraryDraftGeneration.current;
    if (!signal || !editor || isDispatchingRef.current) throw Error(t('chat.composer.folderReadFailed'));
    const batch = await prepareLibraryDraft(picks, { slots: freeSlots(), images: canDraftImagesRef.current, taskDraft: !!initialDraft, signal });
    try {
      signal.throwIfAborted();
      if (editor !== editorRef.current || generation !== libraryDraftGeneration.current || isDispatchingRef.current) throw Error(t('chat.composer.folderReadFailed'));
      if (batch.attachments.length > freeSlots()) throw Error(t('chat.composer.maxAttachments', [MAX_ATTACHMENT_COUNT]));
      if (!canDraftImagesRef.current && batch.attachments.some(a => a.type === 'image')) throw Error(t('chat.composer.modelNoImage'));
      if (batch.tokens.length) {
        const text = editor.getValue();
        editor.replaceRange(text.length, text.length, (text && !/\s$/u.test(text) ? ' ' : '') + batch.tokens.join(' ') + ' ');
      }
      if (batch.attachments.length) updateAttachments(prev => [...prev, ...batch.attachments]);
    } catch (error) {
      await releaseFolderUploads(batch.attachments);
      throw error;
    }
  };

  const handleFolderUpload = ({ name, files }: FolderSelection) => {
    const draft = webDropDraft.current;
    if (draft) ingestFolder(name, files, draft.signal);
  };

  const toggleTabMenu = () => {
    if (tabMenu) { setTabMenu(null); editorRef.current?.focus(); return; }
    if (isSlashMenuVisible) dismissSlashMenu();
    const selection = editorRef.current?.getSelection() ?? { start: value.length, end: value.length };
    setActiveReferenceChoice(null);
    setTabMenu({ from: selection.start, to: selection.end, query: '' });
    requestAnimationFrame(() => referenceSearchRef.current?.focus({ preventScroll: true }));
  };

  const toggleSlashMenu = () => {
    if (isSlashMenuVisible) { dismissSlashMenu(); editorRef.current?.focus(); return; }
    const at = editorRef.current?.getSelection().end ?? value.length;
    setTabMenu(null);
    setSlashSearch('');
    setSelectedPromptIndex(null);
    setSlashToken({ from: at, to: at, filter: '' });
    requestAnimationFrame(() => slashSearchRef.current?.focus({ preventScroll: true }));
  };

  return (
    <footer
      className={
        initialDraft
          ? 'relative'
          : 'px-4 py-4 has-[>[data-composer-disclosure]]:pt-1.5 border-t border-border bg-transparent relative'
      }
      onKeyDown={handleFooterKeyDown}
    >
      {imageMount && <EditorDialog.Root open>
        <EditorDialog.Portal>
          <EditorDialog.Overlay className="fixed inset-0 z-50 bg-overlay backdrop-blur-[2px]" />
          <EditorDialog.Content aria-describedby={undefined} className="fixed inset-0 z-50 outline-none"
            onEscapeKeyDown={event => event.preventDefault()}
            onOpenAutoFocus={event => {
              event.preventDefault();
              imageMount.ready(event.target as HTMLElement);
            }}>
            <EditorDialog.Title className="sr-only">{t('chat.imageEditor.editorTitle')}</EditorDialog.Title>
          </EditorDialog.Content>
        </EditorDialog.Portal>
      </EditorDialog.Root>}
      {imageSave && <LibraryUpload kind="files" initial={UPLOADS_ROOT}
        attachment={{ source: imageSave.source, signal: imageSave.signal, description: t('chat.imageEditor.saveHint') }}
        dismiss={imageSave.dismiss} returnToEditor={imageSave.switchedFromComposer} onClose={imageSave.close} onLatest={viewSavedItem} />}
      {!initialDraft && <ConversationWebPages onOpenLibrary={onOpenLibrary} key={'pages-' + (sessionId ?? 'new')} sessionId={sessionId} draft={sessionId ? '' : value} running={!!isAgentRunning} disabled={isDispatching} onPageSelected={(page, previous) => {
          if (sessionIdRef.current !== (sessionId ?? null)) return;
          const editor = editorRef.current;
          if (editor && previous !== undefined && !isDispatchingRef.current) {
            for (const { ref, from, to } of findTabReferences(editor.getValue()).reverse()) {
              if (ref.tabId === previous && ref.url === page.url) editor.replaceRange(from, to, tabReferenceToken({ ...ref, tabId: page.tabId }));
            }
          }
          onPageSelected?.(page, previous);
        }}
        onReference={page => {
          const editor = editorRef.current;
          if (!editor || isDispatchingRef.current) return;
          const { start, end } = editor.getSelection();
          const token = tabReferenceToken({ id: crypto.randomUUID(), tabId: page.tabId, title: page.title, url: page.url,
            ...(vfsPathFromUrl(page.url) !== undefined && { vfsPath: vfsPathFromUrl(page.url) }) });
          editor.replaceRange(start, end, token + ' ');
        }} />}
      {queue.length > 0 && <QueuedMessages
        key={sessionId}
        queue={queue}
        paused={queuePaused}
        onMove={sessionId && onMoveQueued ? move => onMoveQueued(sessionId, move) : undefined}
        disabled={isDispatching}
        onSendNow={(id) => onSendQueuedNow?.(id)}
        onEdit={(item) => void handleEditQueued(item)}
        onRemove={(id) => onRemoveQueued?.(id)}
      />}
      {isAgentRunning && canSend && (
        <p className="mb-1.5 px-1 text-[0.85em] text-muted-foreground">
          {approvalPending
            ? t('chat.composer.followUp.shortcutHint.approvalPending', ['Enter'])
            : t('chat.composer.followUp.shortcutHint.queue', ['Enter', steerShortcut])}
        </p>
      )}

      {!initialDraft && contextUsage?.promptRecommended && onCompact && onDismissCompactionPrompt && (
        <CompactionPromptBar
          key={sessionId ?? 'new'}
          usage={contextUsage}
          busy={agentBusy || isDispatching}
          onCompact={onCompact}
          onDismiss={onDismissCompactionPrompt}
        />
      )}

      <div className="relative border border-border rounded-xl bg-card focus-within:border-border/80 focus-within:ring-2 focus-within:ring-primary/10 transition-all">
        {/* Slash menu — built-in system commands, VFS prompts, and skills */}
        {isSlashMenuVisible && (
          <div
            ref={slashMenuRef}
            data-composer-popup=""
            className={menuClass}
            onKeyDown={(event) => {
              if (!(event.target instanceof HTMLElement) ||
                !event.target.closest('input[type="search"], button[data-prompt-index]') ||
                !handleSlashMenuKeyDown(event.nativeEvent, false)) return;
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            <div className={SLASH_MENU_LIST_CLASS}>
              {slashItems.length === 0 && !(prompts.length === 0 && slashFilter === '') ? (
                <p className="text-[0.85em] text-muted-foreground text-center py-3 px-2.5">
                  {t('chat.composer.noMatch')}
                </p>
              ) : (
                <div className="py-1">
                  {(filteredCommands.length > 0 || filteredPrompts.length > 0 || (prompts.length === 0 && slashFilter === '')) && (
                    <p className={MENU_SECTION_CLASS}>{t('chat.commands.sectionTitle')}</p>
                  )}
                  {filteredCommands.map((cmd, idx) => {
                    const selected = idx === selectedPromptIndex;
                    const hint = getSystemCommandHint(cmd.name, contextUsage);
                    const description = systemCommandDescription(cmd.name);
                    const Icon = SYSTEM_COMMAND_ICONS[cmd.name];
                    return (
                      <button
                        type="button"
                        key={cmd.name}
                        data-prompt-index={idx}
                        disabled={isDispatching}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => handleSystemCommandSelect(cmd)}
                        onFocus={() => setSelectedPromptIndex(idx)}
                        data-highlighted={selected || undefined}
                        className={`${MENU_ROW_CLASS} items-start`}
                      >
                        <Icon aria-hidden="true" className="size-4 mt-0.5 shrink-0 text-success" />
                        <div className="flex-1 min-w-0">
                          <p className="chat-menu-text truncate text-success">{cmd.name}</p>
                          <p className="text-[0.85em] text-muted-foreground truncate">{description}</p>
                        </div>
                        {hint && (
                          <span className="shrink-0 self-center tabular-nums text-[0.78em] text-muted-foreground">
                            {hint}
                          </span>
                        )}
                      </button>
                    );
                  })}
                  {filteredCommands.length === 0 && filteredPrompts.length === 0 && prompts.length === 0 && slashFilter === '' && (
                    <button
                      type="button"
                      onClick={() => onOpenSettings?.('prompts')}
                      className="w-full px-3 py-1.5 text-left text-[0.85em] text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                    >
                      {t('chat.composer.noPrompts')}
                    </button>
                  )}
                  {filteredPrompts.map((p, offset) => {
                    const idx = filteredCommands.length + offset;
                    const selected = idx === selectedPromptIndex;
                    const referenced = selectedPrompts.some(token => token.prompt.filePath === p.filePath);
                    return (
                      <button
                        type="button" key={p.fileName}
                        data-prompt-index={idx}
                        disabled={isDispatching}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => handlePromptSelect(p)}
                        onFocus={() => setSelectedPromptIndex(idx)}
                        data-highlighted={selected || undefined}
                        className={`${MENU_ROW_CLASS} items-start`}
                      >
                        <FileText aria-hidden="true" className="size-4 mt-0.5 shrink-0 text-success" />
                        <div className="flex-1 min-w-0">
                          <p className="chat-menu-text truncate text-success">{p.name}</p>
                          {p.description && (
                            <p className="text-[0.85em] text-muted-foreground truncate">{p.description}</p>
                          )}
                        </div>
                        {referenced && <Check aria-label={t('chat.composer.tabReferenced')} className="size-4 shrink-0 self-center text-primary" />}
                      </button>
                    );
                  })}
                  {filteredSkills.length > 0 && <p className={MENU_SECTION_CLASS}>{t('chat.composer.skillsSection')}</p>}
                  {filteredSkills.map((skill, offset) => {
                    const idx = filteredCommands.length + filteredPrompts.length + offset;
                    const selected = idx === selectedPromptIndex;
                    const referenced = docTokens.some((token) => token.filePath === skill.filePath);
                    return (
                      <button
                        type="button" key={skill.filePath}
                        data-prompt-index={idx}
                        disabled={isDispatching}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => handleSkillSelect(skill)}
                        onFocus={() => setSelectedPromptIndex(idx)}
                        data-highlighted={selected || undefined}
                        className={`${MENU_ROW_CLASS} items-start`}
                      >
                        <Box aria-hidden="true" className="size-4 mt-0.5 shrink-0 text-info" />
                        <div className="flex-1 min-w-0">
                          <p className="chat-menu-text truncate text-info">{skill.name}</p>
                          {skill.description && <p className="text-[0.85em] text-muted-foreground truncate">{skill.description}</p>}
                        </div>
                        {referenced && <Check aria-label={t('chat.composer.tabReferenced')} className="size-4 shrink-0 self-center text-primary" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div className={MENU_FOOTER_CLASS}>
              <input
                ref={slashSearchRef}
                type="search"
                className={MENU_SEARCH_CLASS}
                aria-label={t('chat.composer.searchPromptsAndSkills')}
                placeholder={t('chat.composer.searchPromptsAndSkills')}
                value={slashSearch ?? slashToken?.filter ?? ''}
                onFocus={() => setSlashSearch((query) => query ?? slashToken?.filter ?? '')}
                onChange={(event) => {
                  setSlashSearch(event.target.value);
                  setSelectedPromptIndex(0);
                }}
              />
              {onOpenSettings && <ComposerToolTooltip label={t('chat.composer.goToSettings')}>
                <Button type="button" variant="ghost" size="icon-xs" className="size-7 shrink-0"
                  aria-label={t('chat.composer.goToSettings')} onClick={() => onOpenSettings('skills')}>
                  <Settings className="size-3.5" />
                </Button>
              </ComposerToolTooltip>}
            </div>
          </div>
        )}

        {tabMenu && (
          <div ref={tabMenuRef} data-composer-popup="" role="region" aria-label={t('chat.composer.selectReferences')} className={menuClass}
            onKeyDown={(event) => { if (handleReferenceKeyDown(event.nativeEvent)) event.preventDefault(); }}>
            <div className={MENU_LIST_CLASS}>
              <div className="py-1">
                <p className={MENU_SECTION_CLASS}>{t('chat.composer.tabListTitle')}</p>
                {!visibleTabs.length && <div className={MENU_SECTION_CLASS}>{t('chat.composer.noTabs')}</div>}
                {visibleTabs.map((tab) => {
                  const id = tab.id;
                  const disabled = id === undefined;
                  const referenceOnly = !isReferenceableTab(tab.url);
                  const vfsPath = tab.url ? vfsPathFromUrl(tab.url) : undefined;
                  const referenced = id !== undefined && referencedTabs.has(`${id}:${tab.url ?? ''}`);
                  const highlighted = activeReferenceChoice !== null && selectableTabs[activeReferenceChoice] === tab;
                  return (
                    <button key={id ?? tab.index} type="button" disabled={disabled}
                      data-highlighted={highlighted || undefined}
                      onMouseDown={(event) => event.preventDefault()} onClick={() => insertTabs([tab])}
                      onFocus={() => { if (!disabled) setActiveReferenceChoice(selectableTabs.indexOf(tab)); }}
                      className={`${MENU_ROW_CLASS} items-center disabled:opacity-50`}>
                      <TabIdentity icon={tab.url && tabLink(tab.url) ? tab.favIconUrl : undefined} title={tabTitle(tab)}
                        domain={disabled ? t('chat.composer.tabUnavailable') : referenceOnly ? t('chat.composer.tabBodyUnavailable')
                          : vfsPath ?? tabDomain(tab)} />
                      <Check aria-label={referenced ? t('chat.composer.tabReferenced') : undefined} aria-hidden={!referenced}
                        data-tab-referenced={referenced || undefined}
                        className={`size-4 shrink-0 text-primary ${referenced ? '' : 'invisible'}`} />
                    </button>
                  );
                })}
                <p className={MENU_SECTION_CLASS}>{t('common.history')}</p>
                {historyLoading && <p className={MENU_SECTION_CLASS}>{t('common.loading')}</p>}
                {!historyLoading && !visibleHistory.length && <p className={MENU_SECTION_CLASS}>{t('common.empty.history')}</p>}
                {visibleHistory.map((session, index) => {
                  const title = session.title.trim().slice(0, 512) || 'Chat';
                  const choice = selectableTabs.length + index;
                  const highlighted = activeReferenceChoice === choice;
                  const referenced = historyReferences.some((ref) => ref.sessionId === session.id)
                    || (historyReferences.some((ref) => !ref.sessionId && ref.title === title)
                      && historyChoices.filter((item) => (item.title.trim().slice(0, 512) || 'Chat') === title).length === 1);
                  return (
                    <button key={session.id} type="button" title={session.title} disabled={historyPending || isDispatching}
                      data-highlighted={highlighted || undefined}
                      onMouseDown={(event) => event.preventDefault()} onClick={() => void insertHistory(session.id)}
                      onFocus={() => setActiveReferenceChoice(choice)}
                      className={`${MENU_ROW_CLASS} items-center disabled:opacity-50`}>
                      <History className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{session.title}</span>
                      {referenced && <Check aria-label={t('chat.composer.tabReferenced')} className="size-4 shrink-0 text-primary" />}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className={MENU_FOOTER_CLASS}>
              <input ref={referenceSearchRef} type="search" className={MENU_SEARCH_CLASS}
                aria-label={t('chat.composer.searchReferences')} placeholder={t('chat.composer.searchReferences')}
                value={tabMenu.query} onChange={(event) => {
                  setActiveReferenceChoice(0);
                  setTabMenu({ ...tabMenu, query: event.target.value });
                }} />
            </div>
          </div>
        )}
        {pendingOffice.length > 0 && <div className="flex flex-wrap gap-1 px-2.5 pt-2" role="status">
          {pendingOffice.map(item => <span key={item.id} className="flex min-w-0 items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs">
            <span className="truncate">{t('chat.composer.parsingOffice', [item.name])}</span>
            <Button type="button" variant="ghost" size="xs" onClick={item.cancel}>{t('common.cancel')}</Button>
          </span>)}
        </div>}
        {/* Top row: tools + attachments */}
        <div className="flex flex-wrap items-center gap-0.5 px-2.5 pt-2.5 pb-2">
          <ComposerUploadButton
            key={sessionId ?? "new-folder-picker"}
            accept={uploadAccept}
            disabled={isDispatching}
            folderMaxBytes={folderMaxBytes}
            focusEditor={() => editorRef.current?.focus()}
            onLibrary={handleLibraryPick}
            onFiles={(files) => addDroppedFiles(files, [])}
            onFolder={handleFolderUpload}
          />
          <ComposerToolTooltip label={t('chat.composer.selectReferences')}>
            <Button ref={tabTriggerRef} type="button" variant="ghost" size="icon-xs" className="size-7"
              aria-label={t('chat.composer.selectReferences')}
              aria-expanded={tabMenuOpen} disabled={isDispatching}
              onMouseDown={(event) => event.preventDefault()}
              onClick={toggleTabMenu}>
              <AtSign className="size-3.5" />
            </Button>
          </ComposerToolTooltip>
          <ComposerToolTooltip label={t('chat.composer.selectPromptsAndSkills')}>
            <Button ref={slashTriggerRef} type="button" variant="ghost" size="icon-xs" className="size-7"
              aria-label={t('chat.composer.selectPromptsAndSkills')}
              aria-expanded={isSlashMenuVisible} disabled={isDispatching}
              onMouseDown={(event) => event.preventDefault()}
              onClick={toggleSlashMenu}>
              <Paperclip className="size-3.5" />
            </Button>
          </ComposerToolTooltip>
          <ComposerToolTooltip label={isPicking ? t('chat.composer.cancelPick') : t('chat.composer.pickElement')}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={isPicking ? t('chat.composer.cancelPick') : t('chat.composer.pickElement')}
              type="button" onClick={handlePickElement}
              disabled={isDispatching}
              className={`size-7 ${isPicking ? 'bg-primary/15 text-primary hover:bg-primary/25 hover:text-primary' : ''}`}
            >
              <MousePointer2 className="size-3.5" />
            </Button>
          </ComposerToolTooltip>
          <RecordButton composer={recordingComposer} disabled={isDispatching} />
          <ScreenshotButton disabled={isDispatching} supportsImage={supportsImage} vfsTarget={vfsTarget} onCapture={handleScreenshot} />
          {!initialDraft && mobileSupported && (
            <ComposerToolTooltip label={t('chat.composer.mobileMode')}>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t('chat.composer.mobileMode')}
                className={`size-7 ${isActiveTabMobile ? 'bg-primary/15 text-primary hover:bg-primary/25 hover:text-primary' : ''}`}
                onClick={toggleMobile}
                disabled={isDispatching}
              >
                <Smartphone className="size-3.5" />
              </Button>
            </ComposerToolTooltip>
          )}
        </div>

        {/* Rich-text composer: inline Skill pills + position-0 prompt mark, scrolling with content. */}
        <ComposerEditor
          ref={editorRef}
          value={value}
          bindings={bindings}
          onUpdate={handleEditorUpdate}
          tabFailures={tabFailures}
          inlineAttachments={inlineAttachments}
          onPreviewFile={filePreviews.open}
          onEditImage={canDraftImages && !isDispatching ? handleEditImage : undefined}
          skills={skills}
          promptNames={promptNames}
          enableSystemCommands={!initialDraft}
          systemCommandDescriptions={systemCommandDescriptions}
          selectedPrompts={selectedPrompts}
          selectedCommands={selectedCommands}
          suggestion={visibleSuggestion?.text}
          placeholder={t(initialDraft ? 'chat.taskMaterials.placeholder' : 'chat.composer.placeholder')}
          disabled={isDispatching}
          autoFocus={autoFocus}
          onKeyDown={handleKeyDown}
          onPasteImages={handlePasteImages}
          onPasteAttachments={restorePastedAttachments}
          onPasteText={restorePastedPrompts}
          onDropFiles={(files) => addDroppedFiles(files, [])}
          className="chat-text-input chat-font text-foreground"
        />

        {/* Bottom row: actions */}
        {!initialDraft && <div className="@container/composer flex flex-nowrap items-center gap-1 px-2 pb-1.5">
          <div className={`flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden ${isDispatching ? 'pointer-events-none opacity-60' : ''}`}>
            <div className="flex min-w-0 [&>button]:min-w-0 [&>button]:shrink">
              <ModelSelector
                activeModel={currentModel}
                configuredProviders={providers}
                customProviders={customProviderList}
                onSelect={handleModelSelect}
                showAddModels
              />
            </div>
            {(thinkingLevels.length > 1 || thinkingLevels.includes('ultra')) && (
              <ThinkingLevelSelector
                level={displayThinkingLevel}
                levels={thinkingLevels}
                onSelect={handleThinkingSelect}
              />
            )}
          </div>

          <div className="ml-auto flex shrink-0 items-center justify-end gap-1">
            <ApprovalPolicySelector
              policy={approvalPolicy}
              onSelect={policy => onApprovalPolicyChange?.(policy)}
              disabled={isDispatching || approvalPolicyDisabled}
            />
            <ContextUsageIndicator usage={contextUsage} onCompact={onCompact} busy={agentBusy || isDispatching} />
            {speech.supported && (
              <MicButton
                state={speech.state}
                onClick={() => { void handleMicClick(); }}
                disabled={isDispatching}
              />
            )}
            {showStop ? (
              <Button
                variant="destructive"
                size="icon-xs"
                onClick={() => onCancel?.()}
                title={t('chat.composer.stop')}
                aria-label={t('chat.composer.stop')}
                className="size-7 hover:shadow-xs"
              >
                <Square className="size-3.5" fill="currentColor" />
              </Button>
            ) : null}
            {showStop && !canSend ? null : isAgentRunning ? (
              <Button
                variant="default"
                size="icon-xs"
                data-composer-send=""
                onClick={() => void handleSend(buttonDelivery)}
                disabled={isDispatching}
                title={t(buttonDelivery === 'queue' ? 'chat.composer.followUp.queue' : 'chat.composer.followUp.steer')}
                aria-label={t(buttonDelivery === 'queue' ? 'chat.composer.followUp.queue' : 'chat.composer.followUp.steer')}
                className="size-7 hover:shadow-xs disabled:opacity-35 disabled:cursor-not-allowed"
              >
                {buttonDelivery === 'queue' ? <ListPlus className="size-3.5" /> : <CornerDownRight className="size-3.5" />}
              </Button>
            ) : (
              <Button
                variant="default"
                size="icon-xs"
                data-composer-send=""
                onClick={() => void handleSend()}
                disabled={!canSend || isDispatching}
                aria-label={t('common.send')}
                className="size-7 hover:shadow-xs disabled:opacity-35 disabled:cursor-not-allowed"
              >
                <Send className="size-3.5" />
              </Button>
            )}
          </div>
        </div>}
      </div>
    </footer>
  );
});
