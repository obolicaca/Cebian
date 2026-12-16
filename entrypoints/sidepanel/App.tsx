import { createPortal } from 'react-dom';
import { useState, useEffect, useCallback, lazy, Suspense } from 'react';
import { Routes, Route, Navigate, matchPath, useNavigate, useLocation } from 'react-router-dom';
import { toast } from 'sonner';
import { browser } from 'wxt/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Toaster } from '@/components/ui/sonner';
import { DialogOutlet } from '@/components/dialogs/outlet';
import { ConfirmOutlet } from '@/components/dialogs/confirm-outlet';
import { UpdateNoticeOutlet } from '@/components/dialogs/update-notice-outlet';
import { liveQuery } from 'dexie';
import type { TaskDraft } from '@/lib/tools/draft-task';
import type { TaskRun, TaskPage } from '@/lib/tasks/types';
import { taskDb } from '@/lib/persistence/task-db';
import { OnceTasksPanel } from '@/components/tasks/OnceTasksPanel';
import { Header } from '@/components/layout/Header';
import { HistoryPanel } from '@/components/layout/HistoryPanel';
import { useStorageItem } from '@/hooks/useStorageItem';
import { useChangelogOnUpdate } from '@/hooks/useChangelogOnUpdate';
import { useChatAppearance } from '@/hooks/useChatAppearance';
import { useFileDropGuard } from '@/hooks/useFileDropZone';
import { pendingSidePanelHandoff, themePreference, type HistoryTab, type SidePanelHandoff } from '@/lib/persistence/storage';
import { ChatLinkStyleContext, FileIconStyleContext, TaskRunningDotsContext, chatAppearanceStyle } from '@/lib/ui/chat-appearance';
import { sessionListChannel } from '@/lib/agent/session-list-channel';
import { t } from '@/lib/i18n';
import { ChatPage } from './pages/chat';
import { useSidePanelToggle } from './useSidePanelToggle';
import { useSidePanelHandoff } from './useSidePanelHandoff';
import { openExtensionTab } from '@/lib/browser/tab-actions';
import { initialLibraryView, libraryView, parseLibraryView, rememberLibraryTab } from '@/lib/library/view';

// Lazy-load Settings: pulls in CodeMirror, react-arborist, lightning-fs,
// all provider/MCP forms, etc. — a large chunk that's only needed once
// the user opens /settings. Keeping it out of the sidepanel's initial
// bundle is the single biggest first-paint win.
const SettingsRoutes = lazy(() =>
  import('./pages/settings').then(m => ({ default: m.SettingsRoutes })),
);
const LibraryPanel = lazy(() =>
  import('@/components/layout/LibraryPanel').then(m => ({ default: m.LibraryPanel })),
);

/** Resolve 'system' to the actual theme based on OS preference (defaults to 'light'). */
function resolveTheme(pref: 'dark' | 'light' | 'system'): 'dark' | 'light' {
  if (pref !== 'system') return pref;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(resolved: 'dark' | 'light') {
  document.documentElement.setAttribute('data-theme', resolved);
}

/**
 * 最近访问过的聊天路由，退出设置时回到这里；缺省 /chat/new 兜底首次进设置的情况。
 * 放在模块级而非 useRef：在设置里切换界面语言会让 App 整体 remount（见 LocaleRoot），
 * ref 会被重置成 /chat/new，「返回」就丢了原会话。
 */
let lastChatPath = '/chat/new';

function App({ standaloneTab }: { standaloneTab?: Pick<chrome.tabs.Tab, 'id' | 'windowId' | 'openerTabId'> }) {
  const [theme, setTheme] = useStorageItem(themePreference, 'system');
  const [themeReady, setThemeReady] = useState(false);
  // 对话区字号 / 字体：与主题一样先读出再渲染，避免首帧按默认字号画完再跳变
  const appearance = useChatAppearance();
  const [initialTaskPage] = useState<TaskPage | undefined>(() => {
    const page = new URLSearchParams(globalThis.location.search).get('tasks');
    return page === 'mine' || page === 'records' || page === 'templates' ? page : undefined;
  });
  const [tasksOpen, setTasksOpen] = useState(!!initialTaskPage);
  const [tasksPage, setTasksPage] = useState<TaskPage>(initialTaskPage ?? 'mine');
  const [draft,setDraft] = useState<TaskDraft>();
  const [run,setRun] = useState<TaskRun>();
  useEffect(() => {
    const openDraft = (event: Event) => {
      const data = (event as CustomEvent<typeof draft>).detail;
      if (!data?.confirmationId || !data.input) return;
      setDraft(data); setTasksPage('mine'); setTasksOpen(true);
    };
    window.addEventListener('cebian:task-draft', openDraft);
    return () => window.removeEventListener('cebian:task-draft', openDraft);
  }, []);
  const [initialHistory] = useState<HistoryTab | null>(() => {
    const tab = new URLSearchParams(globalThis.location.search).get('history');
    return tab === 'regular' || tab === 'automatic' || tab === 'archived' ? tab : null;
  });
  const [historyOpen, setHistoryOpen] = useState(initialHistory !== null);
  const [historyTab, setHistoryTab] = useState<HistoryTab>(initialHistory ?? 'regular');
  const [initialLibrary] = useState(() => parseLibraryView(new URLSearchParams(globalThis.location.search).get('library')));
  const [libraryOpen, setLibraryOpen] = useState(!!initialLibrary);
  const [library, setLibrary] = useState(() => initialLibrary ?? initialLibraryView());
  const [sourceAnchor, setSourceAnchor] = useState<{ sessionId: string; anchors: string[]; requestId: number }>();
  const [chatTitle, setChatTitle] = useState('');
  const [newChatFocusRequest, setNewChatFocusRequest] = useState<{ id: number; text?: string }>({ id: 0 });

  const navigate = useNavigate();
  const location = useLocation();

  // 参与悬浮球的 open/close toggle：上报开启态 + 订阅「自关」指令。
  useSidePanelToggle(!standaloneTab);

  // 「在侧边栏继续」交接：仅当 handoff 的 windowId 命中本窗口时跳转（多窗口不误跳）。
  const goToSession = useCallback(
    (sessionId: string, { taskPage, historyTab: restoredTab, historyAutomatic, libraryView: serializedLibrary }:
      Pick<SidePanelHandoff, 'taskPage' | 'historyTab' | 'historyAutomatic' | 'libraryView'> = {}) => {
      const restoredLibrary = parseLibraryView(serializedLibrary);
      setLibraryOpen(!!restoredLibrary);
      if (restoredLibrary) setLibrary(restoredLibrary);
      setTasksOpen(!!taskPage);
      if (taskPage) {
        setDraft(undefined);
        setTasksPage(taskPage);
      }
      const history = restoredTab !== undefined ? restoredTab
        : historyAutomatic == null ? null : historyAutomatic ? 'automatic' : 'regular';
      setHistoryOpen(history !== null);
      if (history) setHistoryTab(history);
      navigate(`/chat/${sessionId}`);
    },
    [navigate],
  );
  useSidePanelHandoff(goToSession, !standaloneTab);

  // 记住最近访问过的聊天路由（/chat/new 或 /chat/:sessionId），供退出设置时回到原处。
  useEffect(() => {
    if (location.pathname.startsWith('/chat/')) {
      lastChatPath = location.pathname;
    }
  }, [location.pathname]);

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

  const handleNewChat = useCallback((text?: string) => {
    setTasksOpen(false);
    setNewChatFocusRequest(request => ({ id: request.id + 1, text }));
    if (location.pathname === '/chat/new') return;
    setChatTitle('');
    navigate('/chat/new');
  }, [location.pathname, navigate]);

  const handleSelectSession = useCallback((sessionId: string) => {
    setHistoryOpen(false);
    setTasksOpen(false);
    setLibraryOpen(false);
    // If we're already viewing this session, do nothing — clearing chatTitle
    // and navigate-to-same-path would wipe the header without triggering a
    // resubscribe/IPC roundtrip to repopulate it.
    if (location.pathname === `/chat/${sessionId}`) return;
    setChatTitle('');
    navigate(`/chat/${sessionId}`);
  }, [location.pathname, navigate]);

  const openLibrary = useCallback((favoriteId?: string) => {
    if (favoriteId) {
      rememberLibraryTab('favorites');
      setLibrary({ ...libraryView('favorites'), selected: favoriteId });
    }
    setHistoryOpen(false);
    setTasksOpen(false);
    setLibraryOpen(true);
  }, []);

  const openLibrarySource = useCallback((sessionId: string, anchors: string[]) => {
    setSourceAnchor(previous => ({ sessionId, anchors, requestId: (previous?.requestId ?? 0) + 1 }));
    handleSelectSession(sessionId);
  }, [handleSelectSession]);

  function openRunConversation(record: TaskRun) {
    if (!record.sessionId) return;
    setRun(record);
    handleSelectSession(record.sessionId);
  }

  const handleDeleteSession = useCallback((deletedId: string) => {
    // If the deleted session is the one currently open, redirect to new chat
    if (location.pathname === `/chat/${deletedId}`) {
      navigate('/chat/new', { replace: true });
    }
  }, [location.pathname, navigate]);

  // 页头改名：当前路由上的会话 id（/chat/new 不可改名）。走 sessionListChannel 复用同一条
  // 端口。**不做乐观更新**：页头由后台成功后的 session_renamed 广播驱动（hook →
  // sessionTitle → onTitleChange）；失败时页头自然停在旧标题上，这就是回滚——历史面板
  // 关着时它的失败 toast 没人听，页头若乐观改了就再没机会纠正。
  const currentSessionId = matchPath('/chat/:sessionId', location.pathname)?.params.sessionId;
  useEffect(() => {
    if (!currentSessionId || currentSessionId==='new') { setRun(undefined); return; }
    const sub = liveQuery(()=>taskDb.runs.where('sessionId').equals(currentSessionId).first()).subscribe(setRun);
    return ()=>sub.unsubscribe();
  },[currentSessionId]);
  const currentRun = run?.sessionId === currentSessionId ? run : undefined;
  const openTasks = (page:'mine'|'records') => { setDraft(undefined); setTasksPage(page); setTasksOpen(true); };
  const handleExpandChat = async () => {
    try {
      const window = await browser.windows.getCurrent();
      if (window.id === undefined) throw new Error('Browser window unavailable');
      const [opener] = await browser.tabs.query({ active: true, windowId: window.id });
      const url = new URL(browser.runtime.getURL('/sidepanel.html'));
      if (currentSessionId && currentSessionId !== 'new') url.searchParams.set('session', currentSessionId);
      if (tasksOpen) url.searchParams.set('tasks', tasksPage);
      if (historyOpen) url.searchParams.set('history', historyTab);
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
      // Chrome requires sidePanel.open to start inside the click's user gesture.
      await chrome.sidePanel.open(standaloneTab.openerTabId === undefined
        ? { windowId }
        : { tabId: standaloneTab.openerTabId }).catch(() => chrome.sidePanel.open({ windowId }));
      await pendingSidePanelHandoff.setValue({
        windowId,
        sessionId: currentSessionId ?? 'new',
        taskPage: tasksOpen ? tasksPage : undefined,
        historyTab: historyOpen ? historyTab : null,
        libraryView: libraryOpen ? JSON.stringify(library) : null,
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
  const canRename = !!currentSessionId && currentSessionId !== 'new' && chatTitle !== '';
  const handleRenameTitle = useCallback((title: string) => {
    if (!currentSessionId || currentSessionId === 'new') return;
    if (!sessionListChannel.rename(currentSessionId, title)) {
      toast.error(t('chat.session.notConnected'));
    }
  }, [currentSessionId]);

  const inSettings = location.pathname.startsWith('/settings');
  const chatLocation = inSettings ? lastChatPath : location;
  const handleChatNavigation = useCallback((path: string, replace = false) => {
    if (inSettings) {
      lastChatPath = path;
      return;
    }
    navigate(path, { replace });
  }, [inSettings, navigate]);

  // 退出设置：回到进设置前的聊天路由（记不到则 /chat/new 兜底）。
  const handleExitSettings = useCallback(() => {
    navigate(lastChatPath, { replace: true });
  }, [navigate]);

  const revealChat = useCallback(() => {
    setHistoryOpen(false);
    setTasksOpen(false);
    setLibraryOpen(false);
    if (inSettings) handleExitSettings();
  }, [inSettings, handleExitSettings]);

  const revealLearningDraft = useCallback((leaveTranscript: boolean) => {
    setHistoryOpen(false);
    setTasksOpen(false);
    setLibraryOpen(false);
    if (leaveTranscript) navigate('/chat/new');
    else if (inSettings) handleExitSettings();
  }, [navigate, inSettings, handleExitSettings]);

  if (!themeReady || !appearance) return null;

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
        <div className="contents" inert={historyOpen || libraryOpen}>
          {!inSettings && (
            <Header
              currentSessionId={currentSessionId}
              title={tasksOpen ? 'Cebian' : chatTitle || currentRun?.name}
              onRename={!tasksOpen && canRename ? handleRenameTitle : undefined}
              isNewChat={location.pathname === '/chat/new'}
              displayActions={displayActions}
              onOpenSettings={() => navigate('/settings')}
              onNewChat={() => handleNewChat()}
              onBackFromTasks={tasksOpen ? () => setTasksOpen(false) : undefined}
              onOpenTasks={() => openTasks('mine')}
              onOpenHistory={() => setHistoryOpen(true)}
              onOpenLibrary={() => openLibrary()}
            />
          )}

          {/* Keep the composer and its in-memory attachments mounted while settings is open. */}
          <div className={inSettings || tasksOpen ? 'hidden' : 'contents'} inert={inSettings || tasksOpen}>
            <Routes location={chatLocation}>
              <Route path="/chat/:sessionId" element={
                <FileIconStyleContext.Provider value={appearance.fileIconStyle}>
                  <ChatLinkStyleContext.Provider value={appearance.linkStyle}>
                    <ChatPage
                      visible={!historyOpen && !tasksOpen && !libraryOpen && !inSettings}
                      taskTranscript={!!currentRun}
                      transcriptRun={currentRun}
                      newChatFocusRequest={newChatFocusRequest}
                      pageQuoteTabId={standaloneTab?.id}
                      onPageQuote={revealChat}
                      onLearningDraft={revealLearningDraft}
                      onOpenSettings={(section) => navigate(section ? `/settings/${section}` : '/settings')}
                      onNewChat={() => handleNewChat()}
                      onNavigateChat={handleChatNavigation}
                      onTitleChange={setChatTitle}
                      onOpenLibrary={openLibrary}
                      sourceAnchor={sourceAnchor}
                    />
                  </ChatLinkStyleContext.Provider>
                </FileIconStyleContext.Provider>
              } />
              <Route path="*" element={<Navigate to="/chat/new" replace />} />
            </Routes>
          </div>

          {inSettings && (
            <Routes>
              <Route
                path="/settings/*"
                element={
                  <Suspense fallback={null}>
                    <SettingsRoutes basePath="/settings" showBackButton showOpenInTab onBack={handleExitSettings} />
                  </Suspense>
                }
              />
            </Routes>
          )}

           {tasksOpen && <OnceTasksPanel key={draft?.confirmationId ?? 'tasks'} initialDraft={draft?.input} scheduleHint={draft?.scheduleHint}
            confirmationId={draft?.confirmationId} page={tasksPage} onPageChange={setTasksPage} onClose={() => setTasksOpen(false)}
            onOpenSession={openRunConversation}
            onCreateInChat={() => handleNewChat(t('chat.scheduledTasks.creationPrompt'))} />}
        </div>
        <HistoryPanel
          open={historyOpen}
          tab={historyTab}
          onTabChange={setHistoryTab}
          displayActions={displayActions}
          onClose={() => setHistoryOpen(false)}
          onOpenRun={openRunConversation}
          onSelectSession={handleSelectSession}
          onDeleteSession={handleDeleteSession}
          onOpenLibrary={openLibrary}
        />
        {libraryOpen && <Suspense fallback={<div className="absolute inset-0 z-40 grid place-items-center bg-background text-sm text-muted-foreground"
          role="status">{t('common.loading')}</div>}>
          <FileIconStyleContext.Provider value={appearance.fileIconStyle}>
            <ChatLinkStyleContext.Provider value={appearance.linkStyle}>
              <LibraryPanel view={library} onView={setLibrary} displayActions={displayActions}
                onClose={() => setLibraryOpen(false)} onSource={openLibrarySource} />
            </ChatLinkStyleContext.Provider>
          </FileIconStyleContext.Provider>
        </Suspense>}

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
