import { useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArchiveRestore, ArrowLeft, MessageSquare, Pin, PinOff, Search, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import { type SessionMeta } from '@/lib/ipc/protocol';
import type { SessionPlacement } from '@/lib/persistence/db';
import type { HistoryTab } from '@/lib/persistence/storage';
import { useSessionList } from '@/hooks/useSessionList';
import { groupArchivedSessions, groupSessions, type HistoryBucket } from '@/components/layout/history-grouping';
import { rangeBetween, visibleOrder } from '@/components/layout/history-selection';
import { HistorySessionRow } from '@/components/layout/HistorySessionRow';
import { toast } from 'sonner';
import { showConfirm } from '@/lib/ui/dialog';
import { getDisplayLanguage, t } from '@/lib/i18n';
import { normalizeSearchText } from '@/lib/agent/history-search';
import { useTaskHistory } from '@/hooks/useTaskHistory';
import { useLiveTasks } from '@/hooks/useLiveTasks';
import { summarizeTasks } from '@/lib/agent/task-activity';
import { sessionListChannel } from '@/lib/agent/session-list-channel';
import { TaskStatusDot } from '@/components/common/TaskStatusDot';
import { groupLabel, RunStatusLabel } from '@/components/tasks/TaskRecords';
import { useHistorySearch } from '@/hooks/useHistorySearch';

import { listLibraryFavorites, removeLibraryFavorite, saveConversationFavorite, subscribeLibraryFavorites } from '@/lib/library/favorites';
import type { TaskRun } from '@/lib/tasks/types';
import { HeaderDisplayActions, type HeaderDisplayActionsProps } from './HeaderDisplayActions';

interface HistoryPanelProps {
  displayActions?: HeaderDisplayActionsProps;
  /** 多栏模式下嵌在单个分栏内部时启用紧凑内边距并隐藏全局显示操作按钮。 */
  embedded?: boolean;
  /** 当前已在任意分栏打开的会话 id 集合（用于隐藏已打开行的「在新分栏打开」操作）。 */
  openSessionIds?: ReadonlySet<string>;
  /** 未满 3 栏时在未打开会话行上展示「在新分栏打开」。 */
  onOpenInNewPane?: (sessionId: string) => void;
  tab: HistoryTab;
  onTabChange: (tab: HistoryTab) => void;
  onOpenRun: (run: TaskRun) => void;
  open: boolean;
  onClose: () => void;
  onSelectSession: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
  onOpenLibrary?: (favoriteId: string) => void;
}

function isExecutionDay(bucket: HistoryBucket): bucket is `day:${number}` {
  return bucket.startsWith('day:');
}

function formatRelativeTime(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return t('common.time.justNow');
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t('common.time.minutesAgo', [minutes]);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('common.time.hoursAgo', [hours]);
  const days = Math.floor(hours / 24);
  if (days < 30) return t('common.time.daysAgo', [days]);
  const months = Math.floor(days / 30);
  if (months < 12) return t('common.time.monthsAgo', [months]);
  return t('common.time.yearsAgo', [Math.floor(months / 12)]);
}

export function HistoryPanel({
  displayActions,
  embedded = false,
  openSessionIds,
  onOpenInNewPane,
  tab,
  onTabChange,
  open,
  onClose,
  onSelectSession,
  onOpenRun,
  onDeleteSession,
  onOpenLibrary,
}: HistoryPanelProps) {
  // 列表和归档走原有通道，运行状态只取后台的实时快照。
  const ordinary = useSessionList(open);
  const automatic = tab === 'automatic';
  const archived = tab === 'archived';
  const tasks = useTaskHistory(open);
  const live = useLiveTasks();
  const liveById = new Map(live.map(task => [task.sessionId, task.status]));
  const categories = useMemo(() => {
    const byId = new Map<string, HistoryTab>();
    for (const row of ordinary.sessions) byId.set(row.id, row.archivedAt == null ? 'regular' : 'archived');
    for (const row of tasks.sessions) byId.set(row.id, row.archivedAt == null ? 'automatic' : 'archived');
    return byId;
  }, [ordinary.sessions, tasks.sessions]);
  useEffect(() => {
    const missing = open ? live.map(task => task.sessionId).filter(id => !categories.has(id)) : [];
    sessionListChannel.refreshMissing(missing);
  }, [open, live, categories]);
  const loading = automatic ? tasks.loading : ordinary.loading || (archived && tasks.loading);
  const taskHistoryFailed = (automatic || archived) && tasks.failed;
  const allSessions = useMemo(() => archived
    ? [...new Map([...ordinary.sessions, ...tasks.sessions].map(session => [session.id, session])).values()]
    : automatic ? tasks.sessions : ordinary.sessions,
  [archived, automatic, ordinary.sessions, tasks.sessions]);
  const sessions = useMemo(() => allSessions.filter(session => (session.archivedAt != null) === archived),
    [allSessions, archived]);
  const { remove, setPlacement, rename } = ordinary;
  const locale = getDisplayLanguage();
  const [favoriteIds, setFavoriteIds] = useState<ReadonlyMap<string, string>>(new Map());
  const [favoritesReady, setFavoritesReady] = useState(false);
  const [savingFavorites, setSavingFavorites] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (!open) {
      setFavoritesReady(false);
      return;
    }
    let generation = 0;
    const refresh = async () => {
      const current = ++generation;
      try {
        const favorites = await listLibraryFavorites();
        if (generation !== current) return;
        setFavoriteIds(new Map(favorites.flatMap(favorite =>
          favorite.kind === 'conversation' ? [[favorite.sessionId, favorite.id] as const] : [],
        )));
        setFavoritesReady(true);
      } catch (error) {
        console.warn('[history] reading favorites failed', error);
        if (generation === current) setFavoritesReady(false);
      }
    };
    const unsubscribe = subscribeLibraryFavorites(() => void refresh());
    void refresh();
    return () => { generation++; unsubscribe(); };
  }, [open]);

  const toggleFavorite = async (sessionId: string) => {
    if (!favoritesReady || savingFavorites.has(sessionId)) return;
    const existingId = favoriteIds.get(sessionId);
    setSavingFavorites(current => new Set(current).add(sessionId));
    try {
      if (existingId) {
        await removeLibraryFavorite(existingId);
      } else {
        const favorite = await saveConversationFavorite(sessionId);
        toast.success(t('vfs.library.saved'), {
          action: onOpenLibrary ? { label: t('vfs.library.viewFavorite'), onClick: () => onOpenLibrary(favorite.id) } : undefined,
        });
      }
    } catch (error) {
      console.warn('[history] updating favorite failed', error);
      toast.error(t('vfs.library.actionFailed'));
    } finally {
      setSavingFavorites(current => {
        const next = new Set(current);
        next.delete(sessionId);
        return next;
      });
    }
  };

  // 分组边界只随列表变化重算（`Date.now()` 不进依赖）；每行的相对时间则在每次渲染时
  // 现算，免得面板长时间开着而时间文案冻在最后一次列表更新的时刻。
  const groups = useMemo(() => archived ? groupArchivedSessions(sessions, Date.now())
    : groupSessions(sessions, Date.now(), automatic ? session => tasks.runs.get(session.id)?.startedAt ?? session.updatedAt : undefined),
  [sessions, archived, automatic, tasks.runs]);
  const [search, setSearch] = useState('');
  const [collapsedSearchBuckets, setCollapsedSearchBuckets] = useState<string[]>([]);
  const searchRef = useRef<HTMLInputElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const query = normalizeSearchText(search);
  const { matchingIds, searching, incomplete } = useHistorySearch(sessions, query, open && !loading, archived ? 'archived' : automatic ? 'task' : 'ordinary');
  const visibleGroups = useMemo(() => {
    if (!query) return groups;
    return groups.flatMap((group) => {
      const matches = group.sessions.filter(({ id }) => matchingIds.has(id));
      return matches.length ? [{ ...group, sessions: matches }] : [];
    });
  }, [groups, query, matchingIds]);
  const selectableSessions = useMemo(
    () => query ? visibleGroups.flatMap((group) => group.sessions) : sessions,
    [query, sessions, visibleGroups],
  );

  // Expand new groups by default while preserving the user's choices on refresh.
  const [openBuckets, setOpenBuckets] = useState<string[]>([]);
  const seenBucketsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const present = groups.map((g) => g.bucket);
    const presentSet = new Set<string>(present);
    const fresh = present.filter((b) => !seenBucketsRef.current.has(b));
    seenBucketsRef.current = presentSet;
    setOpenBuckets((prev) => {
      const kept = prev.filter((b) => presentSet.has(b));
      const opened = fresh.filter((b) => !kept.includes(b));
      if (opened.length === 0 && kept.length === prev.length) return prev;
      return [...kept, ...opened];
    });
  }, [groups]);
  // Keep search collapse states separate from browsing.
  const visibleBuckets = query
    ? visibleGroups.map(({ bucket }) => bucket).filter((bucket) => !collapsedSearchBuckets.includes(bucket))
    : openBuckets;
  const setVisibleBuckets = (buckets: string[]) => {
    if (query) setCollapsedSearchBuckets(visibleGroups.map(({ bucket }) => bucket).filter((bucket) => !buckets.includes(bucket)));
    else setOpenBuckets(buckets);
  };

  const updateSearch = (value: string) => {
    setSearch(value);
    if (normalizeSearchText(value) === query) return;
    setCollapsedSearchBuckets([]);
    viewportRef.current?.scrollTo({ top: 0 });
  };

  // 选择模式：`null` = 不在选择模式。用一个可空集合而不是「布尔 + 集合」，省掉两者可能
  // 互相矛盾的状态（在选择模式却没有集合 / 有集合却不在选择模式）。
  const [selectedIds, setSelectedIds] = useState<Set<string> | null>(null);
  const selectionMode = selectedIds !== null;
  // shift 区间选择的锚点：上一次「不带 shift」点过的那条。
  const anchorRef = useRef<string | null>(null);
  const exitButtonRef = useRef<HTMLButtonElement>(null);

  // 进入选择模式会把行内操作区整个卸掉，而「选择」正是从那里的下拉菜单点进来的——
  // Radix 收尾时想把焦点还给已经不存在的触发按钮，键盘用户的焦点就掉到 body 上了。
  // 等它还完（下一帧）再把焦点放到退出按钮上，既接住焦点也顺带告诉用户怎么退出。
  useEffect(() => {
    if (!selectionMode) return;
    const frame = requestAnimationFrame(() => exitButtonRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [selectionMode]);

  const exitSelection = () => {
    setSelectedIds(null);
    anchorRef.current = null;
  };

  // 面板不会卸载，窗口交接也能切换分类，所以在这里统一清理搜索和选择状态。
  useEffect(() => {
    setSelectedIds(null);
    anchorRef.current = null;
    setSearch('');
    setCollapsedSearchBuckets([]);
  }, [open, tab]);

  useEffect(() => {
    viewportRef.current?.scrollTo({ top: 0 });
  }, [tab]);

  // 重新搜索时先保留仍存在的选中项，搜索完成后再移除不匹配的会话。
  useEffect(() => {
    setSelectedIds((prev) => {
      if (!prev) return prev;
      const alive = new Set((searching ? sessions : selectableSessions).map((s) => s.id));
      const next = new Set([...prev].filter((id) => alive.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [searching, sessions, selectableSessions]);

  const selectedSessions = useMemo(
    () => (selectedIds ? selectableSessions.filter((s) => selectedIds.has(s.id)) : []),
    [selectableSessions, selectedIds],
  );

  // 分叉会话的来源标题查表（issue #60）：源会话已删时查不到，行上退化为通用提示。
  const titleById = useMemo(
    () => new Map(allSessions.map((s) => [s.id, s.title] as const)),
    [allSessions],
  );

  const enterSelection = (sessionId: string) => {
    setSelectedIds(new Set([sessionId]));
    anchorRef.current = sessionId;
  };

  const toggleSelect = (sessionId: string, shiftKey: boolean) => {
    const anchor = anchorRef.current;
    // 区间一律「加选」而非逐个切换：shift 的语义是把这一段拉进来，不该把段内已选的抠掉。
    // range 为 null = 没有有效区间（锚点已失效）：退化成单选，并把锚点换成本次点击的
    // 这条，否则失效锚点会一直卡住后续每一次 shift 点击。
    const range = shiftKey && anchor
      ? rangeBetween(visibleOrder(visibleGroups, visibleBuckets), anchor, sessionId)
      : null;
    if (!range) anchorRef.current = sessionId;
    setSelectedIds((prev) => {
      const next = new Set(prev ?? []);
      if (range) {
        for (const id of range) next.add(id);
        return next;
      }
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const deleteSessions = async (ids: string[]) => {
    if (ids.length === 0) return;
    if (ids.some(id => {
      const status = tasks.runs.get(id)?.status;
      return status === 'running' || status === 'waiting';
    })) {
      toast.error(t('common.historySearch.taskStillRunning'));
      return;
    }
    // 单条删除沿用带标题的旧文案（更具体）；批量用带数量的那套。
    const single = ids.length === 1 ? sessions.find((s) => s.id === ids[0]) : undefined;
    const ok = await showConfirm({
      title: single
        ? t('common.session.deleteConfirmTitle')
        : t('common.session.deleteManyConfirmTitle', ids.length),
      description: single
        ? t('common.session.deleteConfirmDescription', [single.title])
        : t('common.session.deleteManyConfirmDescription', ids.length),
      destructive: true,
      confirmText: t('common.delete'),
    });
    if (!ok) return;
    // 请求没发出去（端口断了）时会话还在，就不能把用户从这些会话上跳走。
    if (!remove(ids)) return;
    for (const id of ids) onDeleteSession?.(id);
    if (selectionMode) exitSelection();
  };

  /** 行内改名提交。请求没发出去（端口断了）要出声，否则输入框一收、什么都没发生。 */
  const renameSession = (id: string, title: string) => {
    if (!rename(id, title)) toast.error(t('chat.session.notConnected'));
  };

  /** 置顶 / 归档的切换：整批都已经是该状态就取消（回到普通），否则设成它。 */
  const togglePlacement = (targets: SessionMeta[], placement: Exclude<SessionPlacement, null>) => {
    if (targets.length === 0) return;
    const field = placement === 'pinned' ? 'pinnedAt' : 'archivedAt';
    const allSet = targets.every((s) => s[field] != null);
    setPlacement(targets.map((s) => s.id), allSet ? null : placement);
  };

  const hasSelection = selectedSessions.length > 0;
  const allSelectedPinned = hasSelection && selectedSessions.every((s) => s.pinnedAt != null);
  const allSelectedArchived = hasSelection && selectedSessions.every((s) => s.archivedAt != null);

  return (
    // 关闭时只是被 translate 到视口外，必须用 inert 摘出焦点链：否则 Tab 会聚焦到面板里的
    // 按钮，浏览器为把它滚进视野去改外层 overflow-hidden 容器的 scrollLeft，页面卡在半截
    // 且 historyOpen 状态不变、无法复位（#91）。
    <div
      inert={!open}
      data-panel-overlay=""
      className={`absolute inset-0 bg-background z-50 flex flex-col transition-transform duration-300 ease-out ${
        open ? 'translate-x-0' : 'translate-x-full'
      }`}
    >
      {/* Header — doubles as the batch action bar while selecting, rather than a floating
          bottom bar that would permanently cover part of an already narrow list. */}
      <header className={`flex shrink-0 items-center gap-2 ${embedded ? 'px-3.5' : 'px-5'} py-4 border-b border-border`}>
        {selectionMode ? (
          <>
            <Button
              ref={exitButtonRef}
              variant="ghost"
              size="icon-xs"
              aria-label={t('common.cancel')}
              onClick={exitSelection}
            >
              <X className="size-5" />
            </Button>
            <span className="font-semibold text-sm truncate min-w-0">
              {t('common.selectedCount', selectedSessions.length)}
            </span>
            <div className="flex items-center gap-0.5 ml-auto shrink-0">
              <Button
                variant="ghost"
                size="icon-xs"
                disabled={!hasSelection}
                aria-label={allSelectedPinned ? t('common.session.unpin') : t('common.session.pin')}
                title={allSelectedPinned ? t('common.session.unpin') : t('common.session.pin')}
                onClick={() => togglePlacement(selectedSessions, 'pinned')}
              >
                {allSelectedPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                disabled={!hasSelection}
                aria-label={allSelectedArchived ? t('common.session.unarchive') : t('common.session.archive')}
                title={allSelectedArchived ? t('common.session.unarchive') : t('common.session.archive')}
                onClick={() => togglePlacement(selectedSessions, 'archived')}
              >
                {allSelectedArchived ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground hover:text-destructive"
                disabled={!hasSelection}
                aria-label={t('common.delete')}
                title={t('common.delete')}
                onClick={() => deleteSessions(selectedSessions.map((s) => s.id))}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          </>
        ) : (
          <>
            <Button variant="ghost" size="icon-xs" aria-label={t('common.back')} onClick={onClose}>
              <ArrowLeft className="size-5" />
            </Button>
            <span className="font-semibold text-sm">{t('common.history')}</span>
            {!embedded && displayActions && (
              <div className="ml-auto flex shrink-0 justify-end gap-2">
                <HeaderDisplayActions {...displayActions} />
              </div>
            )}
          </>
        )}
      </header>

      <nav className={`automatic-tasks-tabs ${embedded ? 'mx-3.5' : 'mx-5'} overflow-x-auto border-b pt-2 text-sm font-medium`} aria-label={t('common.history')}>
        {(['regular', 'automatic', 'archived'] as const).map(item => (
          <button key={item} type="button" aria-pressed={tab === item} onClick={() => onTabChange(item)}>
            {t(item === 'archived' ? 'common.archivedTasks' : item === 'automatic' ? 'chat.scheduledTasks.title' : 'common.regularTasks')}
            <TaskStatusDot className="ms-1 align-middle" status={summarizeTasks(
              live.filter(task => categories.get(task.sessionId) === item),
            ).status} />
          </button>
        ))}
      </nav>
      <div className={`shrink-0 ${embedded ? 'px-3.5' : 'px-5'} pt-3`}>
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={searchRef}
            type="search"
            aria-label={t(automatic ? 'chat.taskManager.search' : 'common.historySearch.label')}
            placeholder={t(automatic ? 'chat.taskManager.search' : 'common.historySearch.placeholder')}
            value={search}
            disabled={selectionMode}
            onChange={(event) => updateSearch(event.target.value)}
            className="h-8 pl-8 pr-9 [&::-webkit-search-cancel-button]:appearance-none"
          />
          {search && !selectionMode && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground"
              aria-label={t('common.historySearch.clear')}
              title={t('common.historySearch.clear')}
              onClick={() => { updateSearch(''); searchRef.current?.focus(); }}
            >
              <X className="size-3.5" />
            </Button>
          )}
        </div>
      </div>

      {/* Body */}
      <ScrollArea viewportRef={viewportRef} className="flex-1 min-h-0">
        <div className={`${embedded ? 'px-3.5' : 'px-5'} py-3`}>
          {loading && (
            <div className="text-center text-sm text-muted-foreground py-12">
              {t('common.loading')}
            </div>
          )}

          {!loading && !taskHistoryFailed && sessions.length === 0 && (
            <div className="flex flex-col items-center gap-2 py-16 text-center">
              <MessageSquare className="size-8 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">{t(archived ? 'common.empty.archivedTasks' : automatic ? 'chat.scheduledTasks.empty' : 'common.empty.history')}</p>
            </div>
          )}

          {!loading && query && sessions.length > 0 && visibleGroups.length === 0 && !incomplete && (
            <p role="status" className="text-center text-sm text-muted-foreground py-12">
              {t(searching ? 'common.historySearch.searching' : 'common.historySearch.noResults')}
            </p>
          )}

          {(incomplete || taskHistoryFailed) && (
            <p role="status" className="px-2 py-3 text-center text-sm text-muted-foreground">
              {t('common.historySearch.incomplete')}
            </p>
          )}

          {!loading && visibleGroups.length > 0 && (
            <Accordion type="multiple" value={visibleBuckets} onValueChange={setVisibleBuckets}>
              {visibleGroups.map((group) => (
                <AccordionItem key={group.bucket} value={group.bucket} className="border-b-0">
                  <AccordionTrigger className="py-2 text-xs text-muted-foreground hover:no-underline">
                    {isExecutionDay(group.bucket)
                      ? groupLabel(Number(group.bucket.slice(4)), 'day', locale)
                      : t(`common.historyGroup.${group.bucket}`)}
                  </AccordionTrigger>
                  <AccordionContent className="pb-1">
                    <div className="flex flex-col gap-1">
                      {group.sessions.map((session) => {
                        const run = tasks.runs.get(session.id);
                        const alreadyOpen = openSessionIds?.has(session.id) ?? false;
                        return (
                          <HistorySessionRow
                            key={session.id}
                            session={session}
                            status={liveById.get(session.id)}
                            details={run && <>
                              <span>{t(`chat.taskRecords.${run.trigger}`)}</span><span>·</span>
                              <time>{new Date(run.startedAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</time>
                              <RunStatusLabel status={run.status} dot={run.status !== 'running' && run.status !== 'waiting'} />
                            </>}
                            category={archived
                              ? t(run || session.origin === 'task' ? 'chat.scheduledTasks.title' : 'common.regularTasks') : undefined}
                            relativeTime={formatRelativeTime(archived ? session.archivedAt ?? session.updatedAt : session.updatedAt)}
                            forkSourceTitle={
                              session.parentSessionId ? titleById.get(session.parentSessionId) : undefined
                            }
                            selectionMode={selectionMode}
                            selected={selectedIds?.has(session.id) ?? false}
                            onOpenInNewPane={!run && !alreadyOpen && onOpenInNewPane
                              ? () => onOpenInNewPane(session.id)
                              : undefined}
                            onOpen={run ? () => onOpenRun(run) : onSelectSession}
                            onToggleSelect={toggleSelect}
                            onEnterSelection={enterSelection}
                            onTogglePin={(s) => togglePlacement([s], 'pinned')}
                            onToggleArchive={(s) => togglePlacement([s], 'archived')}
                            onDelete={(id) => deleteSessions([id])}
                            onRename={renameSession}
                            favorited={favoriteIds.has(session.id)}
                            favoriteDisabled={!favoritesReady || savingFavorites.has(session.id)}
                            onToggleFavorite={() => void toggleFavorite(session.id)}
                          />
                        );
                      })}
                    </div>
                  </AccordionContent>
                </AccordionItem>
              ))}
            </Accordion>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
