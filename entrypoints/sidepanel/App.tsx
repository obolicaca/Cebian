import { createPortal } from 'react-dom';
import {
  type DragEvent,
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { matchPath, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { browser } from 'wxt/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Toaster } from '@/components/ui/sonner';
import { DialogOutlet } from '@/components/dialogs/outlet';
import { ConfirmOutlet } from '@/components/dialogs/confirm-outlet';
import { UpdateNoticeOutlet } from '@/components/dialogs/update-notice-outlet';
import { OnceTasksPanel } from '@/components/tasks/OnceTasksPanel';
import { Header } from '@/components/layout/Header';
import { useStorageItem } from '@/hooks/useStorageItem';
import { useChangelogOnUpdate } from '@/hooks/useChangelogOnUpdate';
import { useChatAppearance } from '@/hooks/useChatAppearance';
import { useFileDropGuard } from '@/hooks/useFileDropZone';
import { openExtensionTab } from '@/lib/browser/tab-actions';
import { sessionListChannel } from '@/lib/agent/session-list-channel';
import { t } from '@/lib/i18n';
import { initialLibraryView, libraryView, parseLibraryView, rememberLibraryTab } from '@/lib/library/view';
import { db } from '@/lib/persistence/db';
import {
  pendingSidePanelHandoff,
  themePreference,
  workspaceLayout,
  type HistoryTab,
  type SidePanelHandoff,
} from '@/lib/persistence/storage';
import type { TaskPage, TaskRun } from '@/lib/tasks/types';
import type { TaskDraft } from '@/lib/tools/draft-task';
import {
  chatAppearanceStyle,
  ChatLinkStyleContext,
  FileIconStyleContext,
  TaskRunningDotsContext,
} from '@/lib/ui/chat-appearance';
import { PaneColumn } from './PaneColumn';
import { SplitDivider } from './SplitDivider';
import { useSidePanelHandoff } from './useSidePanelHandoff';
import { useSidePanelToggle } from './useSidePanelToggle';
import {
  collectOpenSessionIds,
  createDefaultWorkspaceLayout,
  findPaneBySessionId,
  getMainPane,
  isMainPane,
  MAX_PANES,
  normalizeWorkspaceLayout,
  parseWorkspaceLayoutParam,
  resolveExternalTargetPaneId,
  serializeWorkspaceLayoutParam,
  workspaceLayoutReducer,
  type WorkspaceLayoutState,
} from './workspace-layout';

// Lazy-load Settings: pulls in CodeMirror, react-arborist, lightning-fs,
// all provider/MCP forms, etc. — a large chunk that's only needed once
// the user opens /settings. Keeping it out of the sidepanel's initial
// bundle is the single biggest first-paint win.
const SettingsRoutes = lazy(() =>
  import('./pages/settings').then((m) => ({ default: m.SettingsRoutes })),
);
const LibraryPanel = lazy(() =>
  import('@/components/layout/LibraryPanel').then((m) => ({ default: m.LibraryPanel })),
);

const PANE_DRAG_MIME = 'application/x-cebian-pane-id';
const EMPTY_FOCUS_REQUEST: { id: number; text?: string } = { id: 0 };

/**
 * 当前页面生命周期内的实时工作区布局缓存：
 * 在设置页切换界面语言会触发 LocaleRoot 重挂载 App，优先恢复内存中的最新布局，
 * 避免独立标签页重新读取过期的 URL 查询参数把当前改动冲掉。
 */
let cachedPageLayout: WorkspaceLayoutState | null = null;

interface PaneHistoryState {
  open: boolean;
  tab: HistoryTab;
}

const DEFAULT_PANE_HISTORY: PaneHistoryState = { open: false, tab: 'regular' };

/** Resolve 'system' to the actual theme based on OS preference (defaults to 'light'). */
function resolveTheme(pref: 'dark' | 'light' | 'system'): 'dark' | 'light' {
  if (pref !== 'system') return pref;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(resolved: 'dark' | 'light') {
  document.documentElement.setAttribute('data-theme', resolved);
}

function parseSessionIdFromChatPath(path: string): string | null {
  const matched = matchPath('/chat/:sessionId', path)?.params.sessionId;
  return matched && matched !== 'new' ? matched : null;
}

function App({ standaloneTab }: { standaloneTab?: Pick<chrome.tabs.Tab, 'id' | 'windowId' | 'openerTabId'> }) {
  const [theme, setTheme] = useStorageItem(themePreference, 'system');
  const [themeReady, setThemeReady] = useState(false);
  // 对话区字号 / 字体：与主题一样先读出再渲染，避免首帧按默认字号画完再跳变
  const appearance = useChatAppearance();

  const [layout, dispatchLayout] = useReducer(workspaceLayoutReducer, undefined, () => createDefaultWorkspaceLayout());
  const [layoutReady, setLayoutReady] = useState(false);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const persistedOnceRef = useRef(false);

  // 记录用户在本实例打开后是否主动点击 / 切换过某个分栏：
  // 已主动聚焦则外部触发投递给当前激活栏；冷启动唤醒尚未聚焦时回落最右侧主栏。
  const [hasUserFocusedPane, setHasUserFocusedPane] = useState(false);
  const hasUserFocusedPaneRef = useRef(hasUserFocusedPane);
  hasUserFocusedPaneRef.current = hasUserFocusedPane;

  // 仅当由用户按 Tab 导航触发焦点切换时为 true，供 PaneColumn 区分键盘切栏与编程式 autoFocus。
  const keyboardNavigatingRef = useRef(false);
  useEffect(() => {
    let resetFrame = 0;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      keyboardNavigatingRef.current = true;
      cancelAnimationFrame(resetFrame);
      resetFrame = requestAnimationFrame(() => { keyboardNavigatingRef.current = false; });
    };
    const clearKeyboard = () => {
      keyboardNavigatingRef.current = false;
      cancelAnimationFrame(resetFrame);
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerdown', clearKeyboard, true);
    return () => {
      cancelAnimationFrame(resetFrame);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerdown', clearKeyboard, true);
    };
  }, []);
  const isKeyboardNavigating = useCallback(() => keyboardNavigatingRef.current, []);

  // 单会话通知 / 回退独立标签页（/sidepanel.html?session=...）不覆写本地多栏持久化布局。
  const [isSingleSessionStandaloneTab] = useState(() => {
    if (!standaloneTab) return false;
    const search = new URLSearchParams(globalThis.location.search);
    return !parseWorkspaceLayoutParam(search.get('layout')) && !!search.get('session');
  });

  const [initialTaskPage] = useState<TaskPage | undefined>(() => {
    const page = new URLSearchParams(globalThis.location.search).get('tasks');
    return page === 'mine' || page === 'records' || page === 'templates' ? page : undefined;
  });
  const [tasksOpen, setTasksOpen] = useState(!!initialTaskPage);
  const [tasksPage, setTasksPage] = useState<TaskPage>(initialTaskPage ?? 'mine');
  const [draft, setDraft] = useState<TaskDraft>();
  useEffect(() => {
    const openDraft = (event: Event) => {
      const data = (event as CustomEvent<typeof draft>).detail;
      if (!data?.confirmationId || !data.input) return;
      setDraft(data);
      setTasksPage('mine');
      setTasksOpen(true);
    };
    window.addEventListener('cebian:task-draft', openDraft);
    return () => window.removeEventListener('cebian:task-draft', openDraft);
  }, []);

  const [initialHistory] = useState<HistoryTab | null>(() => {
    const tab = new URLSearchParams(globalThis.location.search).get('history');
    return tab === 'regular' || tab === 'automatic' || tab === 'archived' ? tab : null;
  });
  const [historyByPane, setHistoryByPane] = useState<Record<string, PaneHistoryState>>({});
  const [newChatFocusByPane, setNewChatFocusByPane] = useState<Record<string, { id: number; text?: string }>>({});
  const [cancelRequestByPane, setCancelRequestByPane] = useState<Record<string, number>>({});

  const [initialLibrary] = useState(() => parseLibraryView(new URLSearchParams(globalThis.location.search).get('library')));
  const [libraryOpen, setLibraryOpen] = useState(!!initialLibrary);
  const [library, setLibrary] = useState(() => initialLibrary ?? initialLibraryView());
  const [sourceAnchor, setSourceAnchor] = useState<{ sessionId: string; anchors: string[]; requestId: number }>();

  const workspaceRef = useRef<HTMLDivElement>(null);
  const paneElementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const [draggingPaneId, setDraggingPaneId] = useState<string | null>(null);
  const [dropHint, setDropHint] = useState<{ paneId: string; side: 'left' | 'right' } | null>(null);

  const navigate = useNavigate();
  const location = useLocation();
  const locationPathRef = useRef(location.pathname);
  locationPathRef.current = location.pathname;
  const inSettings = location.pathname.startsWith('/settings');

  // 参与悬浮球的 open/close toggle：等工作区水合完成后再应答 CHECK_SIDEPANEL_KIND，
  // 确保背景直发 OPEN_SIDEPANEL_SESSION_KIND 时布局与交接监听均已就绪。
  useSidePanelToggle(!standaloneTab && layoutReady);

  // 初始化工作区布局：同页 remount 优先取内存缓存，否则依次承接 `?layout=`、`?session=` 或本地持久化布局，
  // 并核对 Dexie 现存会话（已删除的会话安全回退为空白新对话）。
  useEffect(() => {
    let cancelled = false;
    const search = new URLSearchParams(globalThis.location.search);
    const paramLayout = parseWorkspaceLayoutParam(search.get('layout'));
    const paramSession = search.get('session');
    const cached = cachedPageLayout;

    const loadExistingIds = () =>
      db.sessions
        .toCollection()
        .primaryKeys()
        .then((ids) => new Set(ids))
        .catch(() => undefined);

    void (async () => {
      const [storedLayout, existingIds] = await Promise.all([
        cached || paramLayout || paramSession ? Promise.resolve(null) : workspaceLayout.getValue().catch(() => null),
        loadExistingIds(),
      ]);
      if (cancelled) return;

      let nextLayout: WorkspaceLayoutState;
      if (cached) {
        nextLayout = normalizeWorkspaceLayout(cached, existingIds);
      } else if (paramLayout) {
        nextLayout = normalizeWorkspaceLayout(paramLayout, existingIds);
        setHasUserFocusedPane(true);
      } else if (paramSession) {
        const validSession = !existingIds || existingIds.has(paramSession) ? paramSession : null;
        nextLayout = createDefaultWorkspaceLayout(validSession);
      } else if (storedLayout) {
        nextLayout = normalizeWorkspaceLayout(storedLayout, existingIds);
      } else {
        nextLayout = createDefaultWorkspaceLayout();
      }

      cachedPageLayout = nextLayout;
      dispatchLayout({ type: 'replaceLayout', layout: nextLayout });
      if (initialHistory && !cached) {
        setHistoryByPane({ [nextLayout.activePaneId]: { open: true, tab: initialHistory } });
      }
      setLayoutReady(true);
    })();

    return () => { cancelled = true; };
  }, [initialHistory]);

  // 布局变化后同步内存缓存并持久化到本地 storage（跳过首帧水合与单会话独立标签页）。
  useEffect(() => {
    if (!layoutReady) return;
    cachedPageLayout = layout;
    if (!persistedOnceRef.current) {
      persistedOnceRef.current = true;
      return;
    }
    if (isSingleSessionStandaloneTab) return;
    void workspaceLayout.setValue(layout).catch((error) => {
      console.warn('[workspace] persisting layout failed:', error);
    });
  }, [isSingleSessionStandaloneTab, layout, layoutReady]);

  // 全局监听会话删除广播（含来自其他窗口的删除），安全重置受影响分栏为空白新对话。
  useEffect(() => sessionListChannel.subscribeDeleted((ids) => {
    for (const id of ids) {
      dispatchLayout({ type: 'clearDeletedSession', sessionId: id });
    }
  }), []);

  const exitSettingsIfNeeded = useCallback(() => {
    if (locationPathRef.current.startsWith('/settings')) {
      navigate('/chat/new', { replace: true });
    }
  }, [navigate]);

  const scrollPaneIntoView = useCallback((paneId: string) => {
    requestAnimationFrame(() => {
      paneElementsRef.current.get(paneId)?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    });
  }, []);

  /** 将 DOM 焦点迁入目标分栏的可见输入框，避免继续打字或按 Esc 仍留在上一栏。 */
  const focusPaneEditor = useCallback((paneId: string, skipIfHistoryOpen = false) => {
    const paneEl = paneElementsRef.current.get(paneId);
    if (!skipIfHistoryOpen) {
      const editorEl = Array.from(
        paneEl?.querySelectorAll<HTMLElement>('[contenteditable="true"], [role="textbox"]') ?? [],
      ).find((el) => !el.closest('[inert], .hidden'));
      if (editorEl) editorEl.focus({ preventScroll: true });
      if ((!editorEl || document.activeElement !== editorEl) && document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    } else if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  }, []);

  const setPaneHistoryOpen = useCallback((paneId: string, open: boolean) => {
    setHistoryByPane((prev) => {
      const current = prev[paneId] ?? DEFAULT_PANE_HISTORY;
      if (current.open === open) return prev;
      return { ...prev, [paneId]: { ...current, open } };
    });
  }, []);

  const setPaneHistoryTab = useCallback((paneId: string, tab: HistoryTab) => {
    setHistoryByPane((prev) => {
      const current = prev[paneId] ?? DEFAULT_PANE_HISTORY;
      if (current.tab === tab) return prev;
      return { ...prev, [paneId]: { ...current, tab } };
    });
  }, []);

  const closeAllPaneHistories = useCallback(() => {
    setHistoryByPane((prev) => {
      let changed = false;
      const next: Record<string, PaneHistoryState> = {};
      for (const [id, entry] of Object.entries(prev)) {
        if (entry.open) {
          changed = true;
          next[id] = { ...entry, open: false };
        } else {
          next[id] = entry;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  // 「在侧边栏继续」与「返回侧边栏」交接：等待布局水合后再消费，避免被初始加载覆盖。
  const goToSession = useCallback(
    (
      sessionId: string,
      view: Pick<SidePanelHandoff, 'taskPage' | 'historyTab' | 'historyAutomatic' | 'libraryView' | 'layout'> = {},
      meta?: { coldOpen: boolean },
    ) => {
      const { taskPage, historyTab: restoredTab, historyAutomatic, libraryView: serializedLibrary, layout: handedLayout } = view;
      const restoredLibrary = parseLibraryView(serializedLibrary);
      setLibraryOpen(!!restoredLibrary);
      if (restoredLibrary) setLibrary(restoredLibrary);
      setTasksOpen(!!taskPage);
      if (taskPage) {
        setDraft(undefined);
        setTasksPage(taskPage);
      }

      const history = restoredTab !== undefined
        ? restoredTab
        : historyAutomatic == null
          ? historyAutomatic
          : historyAutomatic ? 'automatic' : 'regular';

      if (handedLayout) {
        const normalized = normalizeWorkspaceLayout(handedLayout);
        dispatchLayout({ type: 'replaceLayout', layout: normalized });
        setHasUserFocusedPane(true);
        if (history !== undefined) {
          if (history === null) closeAllPaneHistories();
          else setHistoryByPane({ [normalized.activePaneId]: { open: true, tab: history } });
        }
        scrollPaneIntoView(normalized.activePaneId);
        exitSettingsIfNeeded();
        return;
      }

      const currentLayout = layoutRef.current;
      const targetPaneId = resolveExternalTargetPaneId(
        currentLayout,
        !meta?.coldOpen && hasUserFocusedPaneRef.current,
      );
      const normalizedSession = sessionId && sessionId !== 'new' ? sessionId : null;
      const existing = normalizedSession ? findPaneBySessionId(currentLayout, normalizedSession) : undefined;
      const resolvedPaneId = existing ? existing.id : targetPaneId;

      dispatchLayout({ type: 'setPaneSession', paneId: targetPaneId, sessionId: normalizedSession });
      dispatchLayout({ type: 'focusPane', paneId: resolvedPaneId });
      if (history === undefined || history === null) {
        setPaneHistoryOpen(resolvedPaneId, false);
      } else {
        setHistoryByPane((prev) => ({ ...prev, [resolvedPaneId]: { open: true, tab: history } }));
      }
      scrollPaneIntoView(resolvedPaneId);
      exitSettingsIfNeeded();
    },
    [closeAllPaneHistories, exitSettingsIfNeeded, scrollPaneIntoView, setPaneHistoryOpen],
  );
  useSidePanelHandoff(goToSession, !standaloneTab, layoutReady);

  // 侧边栏打开后，若后台在升级时留了「待展示更新日志」标记，则打开更新日志页。
  useChangelogOnUpdate();

  // 文件拖放兜底：拖放区以外松开文件不让浏览器打开它；同时给内部拖动打标记（见 hook）。
  useFileDropGuard();

  // Load theme from storage before first render
  useEffect(() => {
    themePreference.getValue().then((val) => {
      applyTheme(resolveTheme(val ?? 'system'));
      setThemeReady(true);
    });
  }, []);

  // Sync theme changes after initial load
  useEffect(() => {
    if (!themeReady) return;
    applyTheme(resolveTheme(theme));
  }, [theme, themeReady]);

  // Listen for OS theme changes when in 'system' mode
  useEffect(() => {
    if (theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (e: MediaQueryListEvent) => applyTheme(e.matches ? 'dark' : 'light');
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, [theme]);

  const toggleTheme = () => {
    const next = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
    setTheme(next);
  };

  const handleFocusPane = useCallback((paneId: string) => {
    setHasUserFocusedPane(true);
    dispatchLayout({ type: 'focusPane', paneId });
  }, []);

  const handleNewChat = useCallback((paneId: string, text?: string) => {
    setTasksOpen(false);
    setHasUserFocusedPane(true);
    setPaneHistoryOpen(paneId, false);
    dispatchLayout({ type: 'setPaneSession', paneId, sessionId: null });
    dispatchLayout({ type: 'focusPane', paneId });
    setNewChatFocusByPane((prev) => ({
      ...prev,
      [paneId]: { id: (prev[paneId]?.id ?? 0) + 1, text },
    }));
  }, [setPaneHistoryOpen]);

  const handleAddPane = useCallback((sessionId: string | null = null) => {
    setHasUserFocusedPane(true);
    dispatchLayout({ type: 'addPane', sessionId });
    requestAnimationFrame(() => {
      workspaceRef.current?.scrollTo({ left: 0, behavior: 'smooth' });
    });
  }, []);

  const handleClosePane = useCallback((paneId: string) => {
    dispatchLayout({ type: 'closePane', paneId });
    setHistoryByPane((prev) => {
      if (!(paneId in prev)) return prev;
      const next = { ...prev };
      delete next[paneId];
      return next;
    });
    setNewChatFocusByPane((prev) => {
      if (!(paneId in prev)) return prev;
      const next = { ...prev };
      delete next[paneId];
      return next;
    });
    setCancelRequestByPane((prev) => {
      if (!(paneId in prev)) return prev;
      const next = { ...prev };
      delete next[paneId];
      return next;
    });
  }, []);

  const handleSelectSession = useCallback((paneId: string, sessionId: string) => {
    setTasksOpen(false);
    setLibraryOpen(false);
    setHasUserFocusedPane(true);
    const existing = findPaneBySessionId(layoutRef.current, sessionId);
    const resolvedPaneId = existing ? existing.id : paneId;
    setPaneHistoryOpen(paneId, false);
    if (existing) setPaneHistoryOpen(existing.id, false);
    dispatchLayout({ type: 'setPaneSession', paneId, sessionId });
    dispatchLayout({ type: 'focusPane', paneId: resolvedPaneId });
    scrollPaneIntoView(resolvedPaneId);
    if (existing) {
      // 等目标分栏历史面板收起解除 inert 后把焦点迁入对应分栏输入框，完成直接跳转。
      requestAnimationFrame(() => focusPaneEditor(existing.id));
    }
  }, [focusPaneEditor, scrollPaneIntoView, setPaneHistoryOpen]);

  const handleDeleteSession = useCallback((deletedId: string) => {
    dispatchLayout({ type: 'clearDeletedSession', sessionId: deletedId });
  }, []);

  const handlePaneChatNavigation = useCallback((paneId: string, path: string) => {
    const nextSessionId = parseSessionIdFromChatPath(path);
    dispatchLayout({ type: 'setPaneSession', paneId, sessionId: nextSessionId });
  }, []);

  const openLibrary = useCallback((favoriteId?: string) => {
    if (favoriteId) {
      rememberLibraryTab('favorites');
      setLibrary({ ...libraryView('favorites'), selected: favoriteId });
    }
    closeAllPaneHistories();
    setTasksOpen(false);
    setLibraryOpen(true);
  }, [closeAllPaneHistories]);

  const openLibrarySource = useCallback((sessionId: string, anchors: string[]) => {
    setSourceAnchor((previous) => ({ sessionId, anchors, requestId: (previous?.requestId ?? 0) + 1 }));
    handleSelectSession(layoutRef.current.activePaneId, sessionId);
  }, [handleSelectSession]);

  const openRunConversation = useCallback((record: TaskRun) => {
    if (!record.sessionId) return;
    handleSelectSession(getMainPane(layoutRef.current).id, record.sessionId);
  }, [handleSelectSession]);

  const openTasks = useCallback((page: 'mine' | 'records') => {
    setDraft(undefined);
    setTasksPage(page);
    setTasksOpen(true);
  }, []);

  const handleOpenSettings = useCallback((section?: string) => {
    navigate(section ? `/settings/${section}` : '/settings');
  }, [navigate]);

  const handleExitSettings = useCallback(() => {
    navigate('/chat/new', { replace: true });
  }, [navigate]);

  const handlePageQuote = useCallback((paneId: string) => {
    setTasksOpen(false);
    setLibraryOpen(false);
    setPaneHistoryOpen(paneId, false);
    dispatchLayout({ type: 'focusPane', paneId });
    scrollPaneIntoView(paneId);
    exitSettingsIfNeeded();
  }, [exitSettingsIfNeeded, scrollPaneIntoView, setPaneHistoryOpen]);

  const handleLearningDraft = useCallback((paneId: string, leaveTranscript: boolean) => {
    setPaneHistoryOpen(paneId, false);
    setTasksOpen(false);
    setLibraryOpen(false);
    dispatchLayout({ type: 'focusPane', paneId });
    if (leaveTranscript) dispatchLayout({ type: 'setPaneSession', paneId, sessionId: null });
    scrollPaneIntoView(paneId);
    exitSettingsIfNeeded();
  }, [exitSettingsIfNeeded, scrollPaneIntoView, setPaneHistoryOpen]);

  const handleResizeDivider = useCallback((dividerIndex: number, deltaPx: number) => {
    const containerWidth = workspaceRef.current?.clientWidth ?? 0;
    dispatchLayout({ type: 'resizeDivider', dividerIndex, deltaPx, containerWidth });
  }, []);

  const handleResetWidths = useCallback(() => {
    dispatchLayout({ type: 'resetWidths' });
  }, []);

  const handleHeaderDragStart = useCallback((paneId: string, event: DragEvent<HTMLElement>) => {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(PANE_DRAG_MIME, paneId);
    setDraggingPaneId(paneId);
    setDropHint(null);
  }, []);

  const handleHeaderDragEnd = useCallback(() => {
    setDraggingPaneId(null);
    setDropHint(null);
  }, []);

  const handlePaneDragOver = useCallback((targetPaneId: string, event: DragEvent<HTMLElement>) => {
    if (!draggingPaneId) return;
    if (draggingPaneId === targetPaneId) {
      setDropHint((prev) => (prev === null ? prev : null));
      return;
    }
    if (!event.dataTransfer.types.includes(PANE_DRAG_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const rect = event.currentTarget.getBoundingClientRect();
    const side: 'left' | 'right' = event.clientX < rect.left + rect.width / 2 ? 'left' : 'right';
    setDropHint((prev) => (prev?.paneId === targetPaneId && prev.side === side ? prev : { paneId: targetPaneId, side }));
  }, [draggingPaneId]);

  const handlePaneDrop = useCallback((targetPaneId: string, event: DragEvent<HTMLElement>) => {
    const sourcePaneId = draggingPaneId ?? event.dataTransfer.getData(PANE_DRAG_MIME);
    setDraggingPaneId(null);
    setDropHint(null);
    if (!sourcePaneId || sourcePaneId === targetPaneId) return;
    if (!event.dataTransfer.types.includes(PANE_DRAG_MIME)) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const side: 'left' | 'right' = event.clientX < rect.left + rect.width / 2 ? 'left' : 'right';
    setHasUserFocusedPane(true);
    dispatchLayout({ type: 'reorderPanes', fromId: sourcePaneId, toId: targetPaneId, side });
  }, [draggingPaneId]);

  const handleExpandChat = async () => {
    try {
      const window = await browser.windows.getCurrent();
      if (window.id === undefined) throw new Error('Browser window unavailable');
      const [opener] = await browser.tabs.query({ active: true, windowId: window.id });
      const currentLayout = layoutRef.current;
      const activePane = currentLayout.panes.find((pane) => pane.id === currentLayout.activePaneId) ?? getMainPane(currentLayout);
      const activeHistory = historyByPane[activePane.id];
      await workspaceLayout.setValue(currentLayout).catch(() => {});

      const url = new URL(browser.runtime.getURL('/sidepanel.html'));
      url.searchParams.set('layout', serializeWorkspaceLayoutParam(currentLayout));
      if (activePane.sessionId) url.searchParams.set('session', activePane.sessionId);
      if (tasksOpen) url.searchParams.set('tasks', tasksPage);
      if (activeHistory?.open) url.searchParams.set('history', activeHistory.tab);
      if (libraryOpen) url.searchParams.set('library', JSON.stringify(library));
      if (window.state === 'normal') url.searchParams.set('restore', 'normal');
      await openExtensionTab(url.href, { windowId: window.id, openerTabId: opener?.id });
      if (window.state === 'normal') await browser.windows.update(window.id, { state: 'maximized' });
    } catch {
      toast.error(t('errors.openTabFailed'));
    }
  };

  const handleReturnToSidePanel = async () => {
    const windowId = standaloneTab?.windowId;
    if (!standaloneTab || windowId === undefined) return;
    try {
      const currentLayout = layoutRef.current;
      const activePane = currentLayout.panes.find((pane) => pane.id === currentLayout.activePaneId) ?? getMainPane(currentLayout);
      const activeHistory = historyByPane[activePane.id];
      // Chrome requires sidePanel.open to start inside the click's user gesture.
      await chrome.sidePanel.open(standaloneTab.openerTabId === undefined
        ? { windowId }
        : { tabId: standaloneTab.openerTabId }).catch(() => chrome.sidePanel.open({ windowId }));
      await workspaceLayout.setValue(currentLayout).catch(() => {});
      await pendingSidePanelHandoff.setValue({
        windowId,
        sessionId: activePane.sessionId ?? 'new',
        taskPage: tasksOpen ? tasksPage : undefined,
        historyTab: activeHistory?.open ? activeHistory.tab : null,
        libraryView: libraryOpen ? JSON.stringify(library) : null,
        layout: currentLayout,
      });
      const candidates = (await browser.tabs.query({ windowId })).filter((tab) => tab.id !== standaloneTab.id);
      const target = candidates.find((tab) => tab.id === standaloneTab.openerTabId) ?? candidates[0];
      if (target?.id !== undefined) await browser.tabs.update(target.id, { active: true });
      else await browser.tabs.create({ windowId });
      if (new URLSearchParams(globalThis.location.search).get('restore') === 'normal') {
        const window = await browser.windows.get(windowId);
        if (window.state === 'maximized') await browser.windows.update(windowId, { state: 'normal' });
      }
    } catch {
      toast.error(t('errors.openTabFailed'));
    }
  };

  // 工作区快捷键（仅在侧边栏聚焦且未打开设置 / 任务 / 收藏库 / 弹窗时生效）：
  // Alt+1/2/3 切换激活分栏；Alt+N 新增左侧分栏；Alt+W 关闭当前非主栏；Esc 中断当前激活栏任务。
  useEffect(() => {
    if (!layoutReady || inSettings || tasksOpen || libraryOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return;

      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        const current = layoutRef.current;
        if (event.code === 'Digit1' || event.code === 'Digit2' || event.code === 'Digit3') {
          const index = Number(event.code.slice(5)) - 1;
          const target = current.panes[index];
          if (target) {
            event.preventDefault();
            setHasUserFocusedPane(true);
            dispatchLayout({ type: 'focusPane', paneId: target.id });
            const paneEl = paneElementsRef.current.get(target.id);
            paneEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
            focusPaneEditor(target.id, !!historyByPane[target.id]?.open);
          }
          return;
        }
        if (event.code === 'KeyN') {
          if (event.repeat) return;
          if (current.panes.length < MAX_PANES) {
            event.preventDefault();
            handleAddPane(null);
          }
          return;
        }
        if (event.code === 'KeyW') {
          if (event.repeat) return;
          if (current.panes.length > 1 && !isMainPane(current, current.activePaneId)) {
            event.preventDefault();
            handleClosePane(current.activePaneId);
          }
          return;
        }
      }

      if (
        event.key === 'Escape' &&
        !event.repeat &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !event.defaultPrevented
      ) {
        const activeId = layoutRef.current.activePaneId;
        if (historyByPane[activeId]?.open) {
          event.preventDefault();
          setPaneHistoryOpen(activeId, false);
          return;
        }
        if (document.querySelector('[role="listbox"], [role="toolbar"], .cebian-selection-chat, [data-composer-popup]')) return;
        const activeEl = document.activeElement;
        if (activeEl instanceof HTMLInputElement && (activeEl.type === 'text' || activeEl.type === 'search')) return;
        setCancelRequestByPane((prev) => ({ ...prev, [activeId]: (prev[activeId] ?? 0) + 1 }));
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [focusPaneEditor, handleAddPane, handleClosePane, historyByPane, inSettings, layoutReady, libraryOpen, setPaneHistoryOpen, tasksOpen]);

  const openSessionIds = useMemo(() => collectOpenSessionIds(layout), [layout]);
  const externalTargetPaneId = resolveExternalTargetPaneId(layout, hasUserFocusedPane);
  const paneCount = layout.panes.length;
  const canAddPane = paneCount < MAX_PANES;
  const workspaceVisible = !inSettings && !tasksOpen && !libraryOpen;
  const mainPane = getMainPane(layout);

  if (!themeReady || !appearance || !layoutReady) return null;

  const displayActions = {
    theme,
    onToggleTheme: toggleTheme,
    expanded: !!standaloneTab,
    onExpand: !standaloneTab || typeof chrome.sidePanel !== 'undefined'
      ? () => void (standaloneTab ? handleReturnToSidePanel() : handleExpandChat())
      : undefined,
  };

  return (
    <TooltipProvider delayDuration={300}>
      <TaskRunningDotsContext.Provider value={appearance.showTaskRunningDots}>
        <div className="flex flex-col h-screen overflow-hidden relative" style={chatAppearanceStyle(appearance)}>
          <div className="contents" inert={libraryOpen}>
            {!inSettings && tasksOpen && (
              <Header
                currentSessionId={mainPane.sessionId ?? undefined}
                title="Cebian"
                displayActions={displayActions}
                onOpenSettings={() => handleOpenSettings()}
                onNewChat={() => handleNewChat(mainPane.id)}
                onBackFromTasks={() => setTasksOpen(false)}
                onOpenHistory={() => {
                  setTasksOpen(false);
                  setPaneHistoryOpen(mainPane.id, true);
                }}
              />
            )}

            {/* Keep all mounted pane composers and in-memory attachments alive while settings or tasks are open. */}
            <FileIconStyleContext.Provider value={appearance.fileIconStyle}>
              <ChatLinkStyleContext.Provider value={appearance.linkStyle}>
                <div
                  ref={workspaceRef}
                  onDragLeave={(event) => {
                    if (!draggingPaneId) return;
                    const related = event.relatedTarget;
                    if (!(related instanceof Node) || !event.currentTarget.contains(related)) {
                      setDropHint(null);
                    }
                  }}
                  className={
                    inSettings || tasksOpen
                      ? 'hidden'
                      : paneCount > 1
                        ? 'flex flex-1 min-h-0 overflow-x-auto overflow-y-hidden'
                        : 'flex flex-1 min-h-0 overflow-hidden'
                  }
                  inert={inSettings || tasksOpen}
                >
                  {layout.panes.map((pane, index) => {
                    const paneRole = index === paneCount - 1 ? 'main' : 'extra';
                    const paneHistory = historyByPane[pane.id] ?? DEFAULT_PANE_HISTORY;
                    return (
                      <Fragment key={pane.id}>
                        <PaneColumn
                          pane={pane}
                          paneRole={paneRole}
                          paneCount={paneCount}
                          isActive={pane.id === layout.activePaneId}
                          isExternalTarget={pane.id === externalTargetPaneId}
                          workspaceVisible={workspaceVisible}
                          displayActions={displayActions}
                          canAddPane={canAddPane}
                          historyOpen={paneHistory.open}
                          historyTab={paneHistory.tab}
                          openSessionIds={openSessionIds}
                          newChatFocusRequest={newChatFocusByPane[pane.id] ?? EMPTY_FOCUS_REQUEST}
                          cancelRequest={cancelRequestByPane[pane.id] ?? 0}
                          pageQuoteTabId={standaloneTab?.id}
                          sourceAnchor={sourceAnchor}
                          isDragging={draggingPaneId === pane.id}
                          dropSide={dropHint?.paneId === pane.id ? dropHint.side : null}
                          paneRef={(element) => {
                            if (element) paneElementsRef.current.set(pane.id, element);
                            else paneElementsRef.current.delete(pane.id);
                          }}
                          onFocusPane={handleFocusPane}
                          isKeyboardNavigating={isKeyboardNavigating}
                          onNewChat={handleNewChat}
                          onNewPane={() => handleAddPane(null)}
                          onClosePane={handleClosePane}
                          onSelectSession={handleSelectSession}
                          onOpenInNewPane={canAddPane ? (sessionId) => handleAddPane(sessionId) : undefined}
                          onDeleteSession={handleDeleteSession}
                          onNavigateChat={handlePaneChatNavigation}
                          onHistoryOpenChange={setPaneHistoryOpen}
                          onHistoryTabChange={setPaneHistoryTab}
                          onOpenSettings={handleOpenSettings}
                          onOpenTasks={() => openTasks('mine')}
                          onOpenLibrary={openLibrary}
                          onPageQuote={handlePageQuote}
                          onLearningDraft={handleLearningDraft}
                          onHeaderDragStart={handleHeaderDragStart}
                          onHeaderDragEnd={handleHeaderDragEnd}
                          onPaneDragOver={handlePaneDragOver}
                          onPaneDrop={handlePaneDrop}
                        />
                        {index < paneCount - 1 && (
                          <SplitDivider
                            dividerIndex={index}
                            onResize={handleResizeDivider}
                            onResetWidths={handleResetWidths}
                          />
                        )}
                      </Fragment>
                    );
                  })}
                </div>
              </ChatLinkStyleContext.Provider>
            </FileIconStyleContext.Provider>

            <Routes>
              <Route
                path="/settings/*"
                element={
                  <Suspense fallback={null}>
                    <SettingsRoutes basePath="/settings" showBackButton showOpenInTab onBack={handleExitSettings} />
                  </Suspense>
                }
              />
              <Route path="/chat/*" element={null} />
              <Route path="*" element={<Navigate to="/chat/new" replace />} />
            </Routes>

            {tasksOpen && (
              <OnceTasksPanel
                key={draft?.confirmationId ?? 'tasks'}
                initialDraft={draft?.input}
                scheduleHint={draft?.scheduleHint}
                confirmationId={draft?.confirmationId}
                page={tasksPage}
                onPageChange={setTasksPage}
                onClose={() => setTasksOpen(false)}
                onOpenSession={openRunConversation}
                onCreateInChat={() => handleNewChat(mainPane.id, t('chat.scheduledTasks.creationPrompt'))}
              />
            )}
          </div>

          {libraryOpen && (
            <Suspense
              fallback={
                <div
                  className="absolute inset-0 z-40 grid place-items-center bg-background text-sm text-muted-foreground"
                  role="status"
                >
                  {t('common.loading')}
                </div>
              }
            >
              <FileIconStyleContext.Provider value={appearance.fileIconStyle}>
                <ChatLinkStyleContext.Provider value={appearance.linkStyle}>
                  <LibraryPanel
                    view={library}
                    onView={setLibrary}
                    displayActions={displayActions}
                    onClose={() => setLibraryOpen(false)}
                    onSource={openLibrarySource}
                  />
                </ChatLinkStyleContext.Provider>
              </FileIconStyleContext.Provider>
            </Suspense>
          )}

          {createPortal(<Toaster theme={resolveTheme(theme)} />, document.body)}
          <DialogOutlet />
          <ConfirmOutlet />
          <UpdateNoticeOutlet />
        </div>
      </TaskRunningDotsContext.Provider>
    </TooltipProvider>
  );
}

export default App;
