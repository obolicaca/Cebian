import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Settings, SquarePen, History, CirclePlay, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { TaskStatusDot } from '@/components/common/TaskStatusDot';
import { useLiveTasks } from '@/hooks/useLiveTasks';
import { summarizeTasks } from '@/lib/agent/task-activity';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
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
import { HeaderDisplayActions, type HeaderDisplayActionsProps } from './HeaderDisplayActions';

interface HeaderProps {
  currentSessionId?: string;
  title?: string;
  /** 是否处于新会话路由（/chat/new）。新会话且无标题时，标题位回落显示品牌名。 */
  isNewChat?: boolean;
  displayActions: HeaderDisplayActionsProps;
  onOpenSettings: () => void;
  onNewChat: () => void;
  onBackFromTasks?: () => void;
  onOpenTasks?: () => void;
  onOpenHistory: () => void;
  onOpenLibrary?: () => void;
  /** 提供时标题可点击进入行内改名（仅已有会话且标题非空时由 App 传入）。 */
  onRename?: (title: string) => void;
}

export function Header({ title, currentSessionId, isNewChat, displayActions, onOpenSettings, onNewChat, onOpenHistory, onOpenLibrary, onBackFromTasks, onOpenTasks, onRename }: HeaderProps) {
  const { running, waiting, status } = summarizeTasks(useLiveTasks(), currentSessionId);
  const historyLabel = [
    t('common.history'),
    running && t('common.taskActivity.running', running),
    waiting && t('common.taskActivity.waiting', waiting),
  ].filter(Boolean).join(' · ');
  const [renaming, setRenaming] = useState(false);
  const newChatRef = useRef<HTMLButtonElement>(null);
  // 编辑途中入口被收回（切到新会话 / 设置）：退出编辑态，别让输入框悬在一个不能改名的页面上。
  useEffect(() => {
    if (!onRename) setRenaming(false);
  }, [onRename]);
  const renameLabel = t('common.rename');

  return (
    <header className="@container/chat-header z-10 shrink-0 border-b border-border bg-background/90 backdrop-blur-xl">
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 px-5 py-4 @max-[22rem]/chat-header:grid-cols-[minmax(0,1fr)_auto] @max-[22rem]/chat-header:gap-1 @max-[22rem]/chat-header:px-2 @max-[22rem]/chat-header:py-2 @max-[10rem]/chat-header:px-1.5">
        <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-2 @max-[22rem]/chat-header:gap-1 @max-[10rem]/chat-header:gap-0">
          {onBackFromTasks ? <>
            <Button variant="ghost" size="icon-xs" aria-label={t('common.back')} onClick={onBackFromTasks}>
              <ArrowLeft className="size-5" />
            </Button>
            <span className="truncate text-sm font-semibold" title={t('chat.scheduledTasks.title')}>{t('chat.scheduledTasks.title')}</span>
          </> : <>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button ref={newChatRef} variant="ghost" size="icon-xs" aria-label={t('common.newChat')} onClick={onNewChat}>
                  <SquarePen className="size-4.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('common.newChat')}</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-xs" className="relative" onClick={onOpenHistory} aria-label={historyLabel}>
                  <History className="size-4.5" />
                  <TaskStatusDot status={status} className="absolute end-0.5 top-0.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{historyLabel}</TooltipContent>
            </Tooltip>
            {onOpenTasks && <Tooltip>
              <TooltipTrigger asChild><Button variant="ghost" size="icon-xs" className="@max-[22rem]/chat-header:hidden" onClick={onOpenTasks} aria-label={t('chat.scheduledTasks.title')}>
                <CirclePlay className="size-4.5" />
              </Button></TooltipTrigger>
              <TooltipContent>{t('chat.scheduledTasks.title')}</TooltipContent>
            </Tooltip>}
            {onOpenLibrary && <Tooltip>
              <TooltipTrigger asChild><Button variant="ghost" size="icon-xs" className="@max-[22rem]/chat-header:hidden" onClick={onOpenLibrary} aria-label={t('vfs.library.title')}>
                <LibraryIcon className="size-4.5" />
              </Button></TooltipTrigger>
              <TooltipContent>{t('vfs.library.title')}</TooltipContent>
            </Tooltip>}
          </>}
        </div>

        <div className="col-start-3 row-start-1 flex justify-end gap-2 @max-[22rem]/chat-header:col-start-2 @max-[22rem]/chat-header:gap-1 @max-[10rem]/chat-header:gap-0">
          <HeaderDisplayActions {...displayActions} />
          {!onBackFromTasks && <Tooltip>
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
          {!onBackFromTasks && <ResponsiveOverflowMenu label={t('common.moreActions')} fallbackRef={newChatRef}
            triggerClassName="hidden @max-[22rem]/chat-header:inline-flex">
              {onOpenTasks && <DropdownMenuItem onSelect={onOpenTasks}><CirclePlay />{t('chat.scheduledTasks.title')}</DropdownMenuItem>}
              {onOpenLibrary && <DropdownMenuItem onSelect={onOpenLibrary}><LibraryIcon className="size-4" />{t('vfs.library.title')}</DropdownMenuItem>}
              <DropdownMenuItem onSelect={onOpenSettings}><Settings />{t('common.settings')}</DropdownMenuItem>
          </ResponsiveOverflowMenu>}
        </div>

        {!onBackFromTasks && (title || isNewChat) && <div
          className="col-start-2 row-start-1 min-w-0 @max-[22rem]/chat-header:col-span-2 @max-[22rem]/chat-header:col-start-1 @max-[22rem]/chat-header:row-start-2">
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
