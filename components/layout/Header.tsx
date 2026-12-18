import { type DragEvent, type DragEventHandler, type PointerEvent, useEffect, useRef, useState } from 'react';
import { ArrowLeft, CirclePlay, Columns2, History, Pencil, Plus, Settings, SquarePen, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { TaskStatusDot } from '@/components/common/TaskStatusDot';
import { useLiveTasks } from '@/hooks/useLiveTasks';
import { summarizeTasks } from '@/lib/agent/task-activity';
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuTrigger,
  OverflowMenuContent,
} from '@/components/ui/dropdown-menu';
import { ResponsiveOverflowMenu } from '@/components/common/ResponsiveOverflowMenu';
import { InlineRenameInput } from '@/components/common/InlineRenameInput';
import { LibraryIcon } from '@/components/common/LibraryIcon';
import { MAX_SESSION_TITLE_LENGTH } from '@/lib/agent/session-title';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { HeaderDisplayActions, type HeaderDisplayActionsProps } from './HeaderDisplayActions';

type HeaderPaneRole = 'main' | 'extra';

interface HeaderProps {
  currentSessionId?: string;
  title?: string;
  /** 是否处于新会话路由（/chat/new）。新会话且无标题时，标题位回落显示品牌名。 */
  isNewChat?: boolean;
  /** 分栏角色：main 为最右侧主栏（保留全部原图标），extra 为左侧独立分栏（精简顶栏并显示关闭按钮）。 */
  paneRole?: HeaderPaneRole;
  displayActions?: HeaderDisplayActionsProps;
  onOpenSettings?: () => void;
  onNewChat: () => void;
  /** 提供时左上角首个图标升级为 `+` 下拉菜单（新对话 / 新建分栏）。 */
  onNewPane?: () => void;
  /** 达到分栏上限时禁用「新建分栏」菜单项并展示上限提示。 */
  newPaneDisabled?: boolean;
  /** 左侧独立分栏右上角关闭按钮回调（仅 paneRole === 'extra' 时显示）。 */
  onClosePane?: () => void;
  onBackFromTasks?: () => void;
  onOpenTasks?: () => void;
  onOpenHistory: () => void;
  onOpenLibrary?: () => void;
  /** 提供时标题可点击进入行内改名（仅已有会话且标题非空时由 App 传入）。 */
  onRename?: (title: string) => void;
  /** 允许直接拖拽栏头换位（由多栏工作区开启）。 */
  draggable?: boolean;
  onHeaderDragStart?: DragEventHandler<HTMLElement>;
  onHeaderDragEnd?: DragEventHandler<HTMLElement>;
}

const DRAG_SUPPRESS_SELECTOR = 'button:not([data-pane-drag-handle]), input, textarea, [role="menuitem"]';

export function Header({
  title,
  currentSessionId,
  isNewChat,
  paneRole = 'main',
  displayActions,
  onOpenSettings,
  onNewChat,
  onNewPane,
  newPaneDisabled,
  onClosePane,
  onOpenHistory,
  onOpenLibrary,
  onBackFromTasks,
  onOpenTasks,
  onRename,
  draggable,
  onHeaderDragStart,
  onHeaderDragEnd,
}: HeaderProps) {
  const isExtra = paneRole === 'extra';
  const { running, waiting, status } = summarizeTasks(useLiveTasks(), currentSessionId);
  const historyLabel = isExtra
    ? t('common.history')
    : [
      t('common.history'),
      running && t('common.taskActivity.running', running),
      waiting && t('common.taskActivity.waiting', waiting),
    ].filter(Boolean).join(' · ');
  const [renaming, setRenaming] = useState(false);
  const newChatRef = useRef<HTMLButtonElement>(null);
  // HTML5 dragstart 的 event.target 恒为 draggable 宿主（<header>）而非内部点击到的按钮，
  // 因此在 pointerdown 捕获阶段先记录按下源是否落在应抑制拖拽的控件上。
  const dragSuppressedRef = useRef(false);
  // 编辑途中入口被收回（切到新会话 / 设置）：退出编辑态，别让输入框悬在一个不能改名的页面上。
  useEffect(() => {
    if (!onRename) setRenaming(false);
  }, [onRename]);
  const renameLabel = t('common.rename');
  const canDrag = !!draggable && !renaming && !onBackFromTasks;

  const handlePointerDownCapture = (event: PointerEvent<HTMLElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    dragSuppressedRef.current = !!target?.closest(DRAG_SUPPRESS_SELECTOR);
  };

  const handleDragStart = (event: DragEvent<HTMLElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!canDrag || dragSuppressedRef.current || target?.closest(DRAG_SUPPRESS_SELECTOR)) {
      event.preventDefault();
      return;
    }
    onHeaderDragStart?.(event);
  };

  const handleDragEnd = (event: DragEvent<HTMLElement>) => {
    dragSuppressedRef.current = false;
    onHeaderDragEnd?.(event);
  };

  return (
    <header
      draggable={canDrag}
      onPointerDownCapture={canDrag ? handlePointerDownCapture : undefined}
      onDragStart={canDrag ? handleDragStart : undefined}
      onDragEnd={canDrag ? handleDragEnd : undefined}
      className={cn(
        '@container/chat-header z-10 shrink-0 border-b border-border backdrop-blur-xl',
        isExtra ? 'bg-muted/40' : 'bg-background/90',
        canDrag && 'cursor-grab active:cursor-grabbing',
      )}
    >
      <div
        className={cn(
          'grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 py-4',
          isExtra
            ? 'px-4 @max-[14rem]/chat-header:grid-cols-[minmax(0,1fr)_auto] @max-[14rem]/chat-header:gap-1 @max-[14rem]/chat-header:px-2 @max-[14rem]/chat-header:py-2'
            : 'px-5 @max-[22rem]/chat-header:grid-cols-[minmax(0,1fr)_auto] @max-[22rem]/chat-header:gap-1 @max-[22rem]/chat-header:px-2 @max-[22rem]/chat-header:py-2 @max-[10rem]/chat-header:px-1.5',
        )}
      >
        <div
          className={cn(
            'col-start-1 row-start-1 flex min-w-0 items-center gap-2',
            isExtra
              ? '@max-[14rem]/chat-header:gap-1'
              : '@max-[22rem]/chat-header:gap-1 @max-[10rem]/chat-header:gap-0',
          )}
        >
          {onBackFromTasks ? <>
            <Button variant="ghost" size="icon-xs" aria-label={t('common.back')} onClick={onBackFromTasks}>
              <ArrowLeft className="size-5" />
            </Button>
            <span className="truncate text-sm font-semibold" title={t('chat.scheduledTasks.title')}>{t('chat.scheduledTasks.title')}</span>
          </> : <>
            {onNewPane ? (
              <DropdownMenu>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                      <Button ref={newChatRef} variant="ghost" size="icon-xs" aria-label={t('common.workspace.new')}>
                        <Plus className="size-4.5" />
                      </Button>
                    </DropdownMenuTrigger>
                  </TooltipTrigger>
                  <TooltipContent>{t('common.workspace.new')}</TooltipContent>
                </Tooltip>
                <OverflowMenuContent align="start">
                  <DropdownMenuItem onSelect={onNewChat}>
                    <SquarePen />
                    <span>{t('common.newChat')}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={newPaneDisabled} onSelect={onNewPane}>
                    <Columns2 />
                    <span>{t('common.workspace.newPane')}</span>
                    {newPaneDisabled && (
                      <span className="ml-auto pl-2 text-xs text-muted-foreground">
                        {t('common.workspace.maxPanesHint')}
                      </span>
                    )}
                  </DropdownMenuItem>
                </OverflowMenuContent>
              </DropdownMenu>
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button ref={newChatRef} variant="ghost" size="icon-xs" aria-label={t('common.newChat')} onClick={onNewChat}>
                    <SquarePen className="size-4.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t('common.newChat')}</TooltipContent>
              </Tooltip>
            )}

            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-xs" className="relative" onClick={onOpenHistory} aria-label={historyLabel}>
                  <History className="size-4.5" />
                  {!isExtra && <TaskStatusDot status={status} className="absolute end-0.5 top-0.5" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{historyLabel}</TooltipContent>
            </Tooltip>
            {!isExtra && onOpenTasks && <Tooltip>
              <TooltipTrigger asChild><Button variant="ghost" size="icon-xs" className="@max-[22rem]/chat-header:hidden" onClick={onOpenTasks} aria-label={t('chat.scheduledTasks.title')}>
                <CirclePlay className="size-4.5" />
              </Button></TooltipTrigger>
              <TooltipContent>{t('chat.scheduledTasks.title')}</TooltipContent>
            </Tooltip>}
            {!isExtra && onOpenLibrary && <Tooltip>
              <TooltipTrigger asChild><Button variant="ghost" size="icon-xs" className="@max-[22rem]/chat-header:hidden" onClick={onOpenLibrary} aria-label={t('vfs.library.title')}>
                <LibraryIcon className="size-4.5" />
              </Button></TooltipTrigger>
              <TooltipContent>{t('vfs.library.title')}</TooltipContent>
            </Tooltip>}
          </>}
        </div>

        <div
          className={cn(
            'col-start-3 row-start-1 flex justify-end gap-2',
            isExtra
              ? '@max-[14rem]/chat-header:col-start-2 @max-[14rem]/chat-header:gap-1'
              : '@max-[22rem]/chat-header:col-start-2 @max-[22rem]/chat-header:gap-1 @max-[10rem]/chat-header:gap-0',
          )}
        >
          {isExtra ? (
            onClosePane && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    data-pane-close=""
                    aria-label={t('common.workspace.closePane')}
                    onClick={onClosePane}
                  >
                    <X className="size-4.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t('common.workspace.closePane')}</TooltipContent>
              </Tooltip>
            )
          ) : (
            <>
              {displayActions && <HeaderDisplayActions {...displayActions} />}
              {!onBackFromTasks && onOpenSettings && <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="@max-[22rem]/chat-header:hidden"
                    aria-label={t('common.settings')}
                    onClick={onOpenSettings}
                  >
                    <Settings className="size-4.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t('common.settings')}</TooltipContent>
              </Tooltip>}
              {!onBackFromTasks && (onOpenTasks || onOpenLibrary || onOpenSettings) && (
                <ResponsiveOverflowMenu label={t('common.moreActions')} fallbackRef={newChatRef}
                  triggerClassName="hidden @max-[22rem]/chat-header:inline-flex">
                  {onOpenTasks && <DropdownMenuItem onSelect={onOpenTasks}><CirclePlay />{t('chat.scheduledTasks.title')}</DropdownMenuItem>}
                  {onOpenLibrary && <DropdownMenuItem onSelect={onOpenLibrary}><LibraryIcon className="size-4" />{t('vfs.library.title')}</DropdownMenuItem>}
                  {onOpenSettings && <DropdownMenuItem onSelect={onOpenSettings}><Settings />{t('common.settings')}</DropdownMenuItem>}
                </ResponsiveOverflowMenu>
              )}
            </>
          )}
        </div>

        {!onBackFromTasks && (title || isNewChat) && <div
          className={cn(
            'col-start-2 row-start-1 min-w-0',
            isExtra
              ? '@max-[14rem]/chat-header:col-span-2 @max-[14rem]/chat-header:col-start-1 @max-[14rem]/chat-header:row-start-2'
              : '@max-[22rem]/chat-header:col-span-2 @max-[22rem]/chat-header:col-start-1 @max-[22rem]/chat-header:row-start-2',
          )}
        >
          {renaming && title ? (
            <InlineRenameInput
              initial={title}
              ariaLabel={renameLabel}
              maxLength={MAX_SESSION_TITLE_LENGTH}
              onCommit={(next) => {
                setRenaming(false);
                onRename?.(next);
              }}
              onCancel={() => setRenaming(false)}
              className="w-full text-center text-sm font-medium"
            />
          ) : onRename && title ? (
            <button
              type="button"
              data-pane-drag-handle=""
              onClick={() => setRenaming(true)}
              title={`${title} · ${renameLabel}`}
              aria-label={t('common.session.renameChat', [title])}
              className="group flex w-full min-w-0 items-center justify-center gap-1 px-2 text-sm font-medium"
            >
              <span className="truncate">{title}</span>
              <Pencil aria-hidden className="size-3 shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity" />
            </button>
          ) : (
            <span className="block truncate px-2 text-center text-sm font-medium" title={title}>
              {title || (isNewChat ? 'Cebian' : '')}
            </span>
          )}
        </div>}
      </div>
    </header>
  );
}

export type { HeaderPaneRole, HeaderProps };
