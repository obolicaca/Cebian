// 单个独立分栏容器：组合顶栏 Header、聊天页 ChatPage 与栏内嵌入式历史面板 HistoryPanel，
// 承载侧边主题色激活细边框、栏头拖拽换位提示与分栏独立的标题 / 任务记录状态。

import { type DragEvent, type FocusEvent, type PointerEvent, useCallback, useEffect, useRef, useState } from 'react';
import { liveQuery } from 'dexie';
import { toast } from 'sonner';
import { Header, type HeaderPaneRole } from '@/components/layout/Header';
import type { HeaderDisplayActionsProps } from '@/components/layout/HeaderDisplayActions';
import { HistoryPanel } from '@/components/layout/HistoryPanel';
import { sessionListChannel } from '@/lib/agent/session-list-channel';
import { t } from '@/lib/i18n';
import type { HistoryTab } from '@/lib/persistence/storage';
import { taskDb } from '@/lib/persistence/task-db';
import type { TaskRun } from '@/lib/tasks/types';
import { cn } from '@/lib/utils';
import { ChatPage } from './pages/chat';
import { MIN_PANE_WIDTH_PX, type PaneState } from './workspace-layout';

interface PaneColumnProps {
  pane: PaneState;
  paneRole: HeaderPaneRole;
  paneCount: number;
  isActive: boolean;
  isExternalTarget: boolean;
  workspaceVisible: boolean;
  displayActions: HeaderDisplayActionsProps;
  canAddPane: boolean;
  historyOpen: boolean;
  historyTab: HistoryTab;
  openSessionIds: ReadonlySet<string>;
  newChatFocusRequest: { id: number; text?: string };
  cancelRequest: number;
  pageQuoteTabId?: number;
  sourceAnchor?: { sessionId: string; anchors: string[]; requestId: number };
  isDragging: boolean;
  dropSide: 'left' | 'right' | null;
  paneRef?: (element: HTMLElement | null) => void;
  onFocusPane: (paneId: string) => void;
  /** 仅当由键盘 Tab 切入焦点时返回 true，避免挂载 / 切回时的编程式 autoFocus 误抢激活栏。 */
  isKeyboardNavigating: () => boolean;
  onNewChat: (paneId: string) => void;
  onNewPane: () => void;
  onClosePane: (paneId: string) => void;
  onSelectSession: (paneId: string, sessionId: string) => void;
  onOpenInNewPane?: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onNavigateChat: (paneId: string, path: string, replace?: boolean) => void;
  onHistoryOpenChange: (paneId: string, open: boolean) => void;
  onHistoryTabChange: (paneId: string, tab: HistoryTab) => void;
  onOpenSettings: (section?: string) => void;
  onOpenTasks: () => void;
  onOpenLibrary: (favoriteId?: string) => void;
  onPageQuote: (paneId: string) => void;
  onLearningDraft: (paneId: string, leaveTranscript: boolean) => void;
  onHeaderDragStart: (paneId: string, event: DragEvent<HTMLElement>) => void;
  onHeaderDragEnd: () => void;
  onPaneDragOver: (paneId: string, event: DragEvent<HTMLElement>) => void;
  onPaneDrop: (paneId: string, event: DragEvent<HTMLElement>) => void;
}

function PaneColumn({
  pane,
  paneRole,
  paneCount,
  isActive,
  isExternalTarget,
  workspaceVisible,
  displayActions,
  canAddPane,
  historyOpen,
  historyTab,
  openSessionIds,
  newChatFocusRequest,
  cancelRequest,
  pageQuoteTabId,
  sourceAnchor,
  isDragging,
  dropSide,
  paneRef,
  onFocusPane,
  isKeyboardNavigating,
  onNewChat,
  onNewPane,
  onClosePane,
  onSelectSession,
  onOpenInNewPane,
  onDeleteSession,
  onNavigateChat,
  onHistoryOpenChange,
  onHistoryTabChange,
  onOpenSettings,
  onOpenTasks,
  onOpenLibrary,
  onPageQuote,
  onLearningDraft,
  onHeaderDragStart,
  onHeaderDragEnd,
  onPaneDragOver,
  onPaneDrop,
}: PaneColumnProps) {
  const isExtra = paneRole === 'extra';
  const isMultiPane = paneCount > 1;
  const [chatTitle, setChatTitle] = useState('');
  const [run, setRun] = useState<TaskRun>();

  // 从一个已有会话切换到新对话或另一会话时清空旧标题；新对话首次发送创建会话时不清空，
  // 以保留 onSessionCreated 立刻推送过来的标题。
  const prevSessionIdRef = useRef<string | null>(pane.sessionId);
  useEffect(() => {
    const prev = prevSessionIdRef.current;
    prevSessionIdRef.current = pane.sessionId;
    if (pane.sessionId === null || (prev !== null && prev !== pane.sessionId)) {
      setChatTitle('');
    }
  }, [pane.sessionId]);

  useEffect(() => {
    const sessionId = pane.sessionId;
    if (!sessionId) {
      setRun(undefined);
      return;
    }
    const sub = liveQuery(() => taskDb.runs.where('sessionId').equals(sessionId).first()).subscribe(setRun);
    return () => sub.unsubscribe();
  }, [pane.sessionId]);

  const currentRun = run?.sessionId === pane.sessionId ? run : undefined;
  const canRename = !!pane.sessionId && chatTitle !== '';

  const handleRenameTitle = useCallback((title: string) => {
    if (!pane.sessionId) return;
    if (!sessionListChannel.rename(pane.sessionId, title)) {
      toast.error(t('chat.session.notConnected'));
    }
  }, [pane.sessionId]);

  const handleOpenRun = useCallback((record: TaskRun) => {
    if (!record.sessionId) return;
    if (!openSessionIds.has(record.sessionId)) setRun(record);
    onHistoryOpenChange(pane.id, false);
    onSelectSession(pane.id, record.sessionId);
  }, [onHistoryOpenChange, onSelectSession, openSessionIds, pane.id]);

  const handleSelectFromHistory = useCallback((sessionId: string) => {
    onHistoryOpenChange(pane.id, false);
    onSelectSession(pane.id, sessionId);
  }, [onHistoryOpenChange, onSelectSession, pane.id]);

  const handleOpenInNewPane = useCallback((sessionId: string) => {
    onHistoryOpenChange(pane.id, false);
    onOpenInNewPane?.(sessionId);
  }, [onHistoryOpenChange, onOpenInNewPane, pane.id]);

  const handleChatNavigate = useCallback((path: string, replace?: boolean) => {
    onNavigateChat(pane.id, path, replace);
  }, [onNavigateChat, pane.id]);

  const handlePageQuote = useCallback(() => {
    onPageQuote(pane.id);
  }, [onPageQuote, pane.id]);

  const handleLearningDraft = useCallback((leaveTranscript: boolean) => {
    onLearningDraft(pane.id, leaveTranscript);
  }, [onLearningDraft, pane.id]);

  // 点击或聚焦非当前栏时激活它，但点击关闭按钮（data-pane-close）不抢焦点。
  const focusIfNotClose = (target: EventTarget | null) => {
    if (target instanceof Element && target.closest('[data-pane-close]')) return;
    onFocusPane(pane.id);
  };

  const handlePointerDownCapture = (event: PointerEvent<HTMLElement>) => {
    focusIfNotClose(event.target);
  };

  const handleFocusCapture = (event: FocusEvent<HTMLElement>) => {
    if (!isKeyboardNavigating()) return;
    focusIfNotClose(event.target);
  };

  const handleDragStart = useCallback((event: DragEvent<HTMLElement>) => {
    onHeaderDragStart(pane.id, event);
  }, [onHeaderDragStart, pane.id]);

  const handleDragOver = (event: DragEvent<HTMLElement>) => {
    onPaneDragOver(pane.id, event);
  };

  const handleDrop = (event: DragEvent<HTMLElement>) => {
    onPaneDrop(pane.id, event);
  };

  return (
    <section
      ref={paneRef}
      data-pane-id={pane.id}
      data-pane-role={paneRole}
      data-pane-active={isActive || undefined}
      onPointerDownCapture={handlePointerDownCapture}
      onFocusCapture={handleFocusCapture}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
      style={isMultiPane ? { flex: `${pane.widthRatio} 1 0%`, minWidth: `${MIN_PANE_WIDTH_PX}px` } : undefined}
      className={cn(
        'relative flex min-h-0 flex-col overflow-hidden',
        isExtra ? 'bg-muted/40' : 'bg-background',
        !isMultiPane && 'min-w-0 flex-1',
        isDragging && 'opacity-75',
      )}
    >
      {isMultiPane && isActive && (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 left-0 z-30 w-[1.5px] bg-primary/50"
            style={{ boxShadow: '2px 0 6px color-mix(in oklab, var(--primary) 14%, transparent)' }}
          />
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 right-0 z-30 w-[1.5px] bg-primary/50"
            style={{ boxShadow: '-2px 0 6px color-mix(in oklab, var(--primary) 14%, transparent)' }}
          />
        </>
      )}

      {dropSide && (
        <div
          aria-hidden
          className={cn(
            'pointer-events-none absolute inset-y-0 z-40 w-0.5 bg-primary',
            dropSide === 'left' ? 'left-0' : 'right-0',
          )}
        />
      )}

      <div className="contents" inert={historyOpen}>
        <Header
          paneRole={paneRole}
          currentSessionId={pane.sessionId ?? undefined}
          title={chatTitle || currentRun?.name}
          onRename={canRename ? handleRenameTitle : undefined}
          isNewChat={!pane.sessionId}
          displayActions={isExtra ? undefined : displayActions}
          onOpenSettings={isExtra ? undefined : () => onOpenSettings()}
          onNewChat={() => onNewChat(pane.id)}
          onNewPane={onNewPane}
          newPaneDisabled={!canAddPane}
          onClosePane={isExtra ? () => onClosePane(pane.id) : undefined}
          onOpenTasks={isExtra ? undefined : onOpenTasks}
          onOpenHistory={() => onHistoryOpenChange(pane.id, true)}
          onOpenLibrary={isExtra ? undefined : () => onOpenLibrary()}
          draggable={isMultiPane}
          onHeaderDragStart={handleDragStart}
          onHeaderDragEnd={onHeaderDragEnd}
        />

        <ChatPage
          visible={workspaceVisible && !historyOpen}
          sessionId={pane.sessionId}
          isExternalTarget={isExternalTarget}
          autoFocus={isActive}
          cancelRequest={cancelRequest}
          taskTranscript={!!currentRun}
          transcriptRun={currentRun}
          newChatFocusRequest={newChatFocusRequest}
          pageQuoteTabId={pageQuoteTabId}
          onPageQuote={handlePageQuote}
          onLearningDraft={handleLearningDraft}
          onOpenSettings={onOpenSettings}
          onNewChat={() => onNewChat(pane.id)}
          onNavigateChat={handleChatNavigate}
          onTitleChange={setChatTitle}
          onOpenLibrary={onOpenLibrary}
          sourceAnchor={sourceAnchor?.sessionId === pane.sessionId ? sourceAnchor : undefined}
        />
      </div>

      <HistoryPanel
        open={historyOpen}
        embedded={isMultiPane || isExtra}
        openSessionIds={openSessionIds}
        displayActions={!isMultiPane && !isExtra ? displayActions : undefined}
        onOpenInNewPane={canAddPane && onOpenInNewPane ? handleOpenInNewPane : undefined}
        tab={historyTab}
        onTabChange={(nextTab) => onHistoryTabChange(pane.id, nextTab)}
        onClose={() => onHistoryOpenChange(pane.id, false)}
        onOpenRun={handleOpenRun}
        onSelectSession={handleSelectFromHistory}
        onDeleteSession={onDeleteSession}
        onOpenLibrary={onOpenLibrary}
      />
    </section>
  );
}

export { PaneColumn };
