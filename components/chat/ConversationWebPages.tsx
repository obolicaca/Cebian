import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { TaskStatusDot, taskStatusLabel } from '@/components/common/TaskStatusDot';
import { TaskRunningDotsContext } from '@/lib/ui/chat-appearance';
import { useLiveTasks } from '@/hooks/useLiveTasks';
import type { TaskStatus } from '@/lib/agent/task-activity';
import { liveQuery } from 'dexie';
import { AtSign, Bookmark, Copy, RotateCw } from 'lucide-react';
import { toast } from 'sonner';
import { useStorageItem } from '@/hooks/useStorageItem';
import { approvalPage, livePageStatuses, pageKey, rankConversationPages, referencedPages, type ConversationPage } from '@/lib/agent/conversation-pages';
import { getSession } from '@/lib/persistence/db';
import { showConversationPages } from '@/lib/persistence/storage';
import { t } from '@/lib/i18n';
import { listWebFavorites, subscribeLibraryFavorites, webFavoriteUrl, type WebFavorite } from '@/lib/library/favorites';
import { bookmarkPage, unbookmarkPage } from '@/lib/ui/web-favorites';
import { copyText } from '@/lib/ui/clipboard';
import { Button } from '@/components/ui/button';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { ResponsiveOverflowMenu } from '@/components/common/ResponsiveOverflowMenu';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { ComposerDisclosure } from './ComposerDisclosure';
import { openTabReference } from './tab-preview';
import { TabIdentity } from './TabIdentity';

function activity(page: ConversationPage, running: boolean) {
  const reading = ['read_page', 'inspect', 'pdf', 'screenshot'].includes(page.operation);
  switch (page.status) {
    case 'referenced': return t('chat.composer.pages.referenced');
    case 'failed': return t('chat.composer.pages.failed');
    case 'active': return running ? t(reading ? 'chat.composer.pages.reading' : 'chat.composer.pages.working') : t('chat.composer.pages.failed');
    case 'done': return t(reading ? 'chat.composer.pages.read' : 'chat.composer.pages.used');
  }
}

type PageProps = {
  disabled: boolean;
  page: ConversationPage;
  sessionId?: string | null;
  onOpenLibrary?: (id: string) => void;
  onPageSelected?: (page: ConversationPage, reboundFrom: number) => void;
  running: boolean;
  onReference: (page: ConversationPage) => void;
};

function usePageBookmarks(enabled: boolean) {
  const [bookmarks, setBookmarks] = useState<Map<string, WebFavorite>>();
  useEffect(() => {
    if (!enabled) return;
    let revision = 0;
    function refresh() {
      const request = ++revision;
      void listWebFavorites().then(items => {
        if (revision === request) setBookmarks(new Map(items.map(item => [item.url, item])));
      }).catch(() => {
        if (revision === request) setBookmarks(undefined);
      });
    }
    const unsubscribe = subscribeLibraryFavorites(refresh);
    refresh();
    return () => { revision++; unsubscribe(); };
  }, [enabled]);
  return bookmarks;
}

function PageRow({ page, sessionId, bookmarks, onOpenLibrary, onPageSelected, running, onReference, disabled, status }: PageProps & {
  status?: TaskStatus;
  bookmarks?: Map<string, WebFavorite>;
}) {
  const [saving, setSaving] = useState(false);
  const url = webFavoriteUrl(page.url);
  const favorite = url && bookmarks?.get(url);
  const showDots = useContext(TaskRunningDotsContext);
  const [tab, setTab] = useState<chrome.tabs.Tab | null>();
  const pageButtonRef = useRef<HTMLButtonElement>(null);
  const afterMenuClose = useRef<(() => void) | undefined>(undefined);
  const id = page.boundTabId ?? page.tabId;
  useEffect(() => {
    if (id < 0) {
      setTab(null);
      return;
    }
    let current = true, revision = 0;
    const updated = (tabId: number, _change: chrome.tabs.OnUpdatedInfo, value: chrome.tabs.Tab) => {
      if (id === tabId) { revision++; setTab(value); }
    };
    const removed = (tabId: number) => { if (id === tabId) { revision++; setTab(null); } };
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(removed);
    chrome.tabs.get(id).catch(() => null).then(value => { if (current && !revision) setTab(value); });
    return () => { current = false; chrome.tabs.onUpdated.removeListener(updated); chrome.tabs.onRemoved.removeListener(removed); };
  }, [id]);
  const matches = tab?.id === id && (tab.pendingUrl || tab.url) === page.url;
  const closed = tab !== undefined && !matches;
  const domain = new URL(page.url).hostname;
  const title = (matches && tab.title) || page.title || domain;
  const ref = { ...page, title, tabId: id };
  const label = status ? taskStatusLabel(status) : activity(page, running);
  const details = [title, page.url, label, page.operation === 'reference' ? '' : page.operation,
    closed ? t('chat.composer.pages.closed') : ''].filter(Boolean).join('\n');
  async function toggleBookmark() {
    if (!url || saving) return;
    setSaving(true);
    try {
      if (favorite) await unbookmarkPage(favorite);
      else await bookmarkPage({ url, title, sessionId: sessionId ?? undefined }, onOpenLibrary);
    } finally {
      setSaving(false);
    }
  }
  const actions = [
    { label: t('chat.composer.pages.copy'), Icon: Copy, run: () => void copyText(page.url), disabled: false, focusComposer: false },
    { label: t('chat.composer.pages.quote'), Icon: AtSign, run: () => onReference(ref), disabled, focusComposer: true },
    { label: t(favorite ? 'vfs.library.removeFavorite' : 'vfs.library.bookmarkPage'), Icon: Bookmark,
      run: () => void toggleBookmark(), disabled: saving || !url || !bookmarks, focusComposer: false,
      pressed: !!favorite },
  ];
  async function jump() {
    try {
      const opened = await openTabReference(ref);
      if (opened !== undefined && opened !== id) onPageSelected?.({ ...page, tabId: opened }, page.tabId);
    } catch { toast.error(t('errors.openTabFailed')); }
  }
  return <li className="group flex h-[26px] min-w-0 items-center gap-1.5 rounded-md bg-transparent ps-1 pe-[7px] transition-colors hover:bg-accent/55 focus-within:bg-accent/40 @max-[18rem]/composer-disclosure:gap-1 @max-[18rem]/composer-disclosure:pe-1.5 @max-[10rem]/composer-disclosure:pe-1">
    <Tooltip><TooltipTrigger asChild>
      <button ref={pageButtonRef} type="button" className="relative flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        aria-label={[closed && t('chat.composer.pages.reopen'), title, status && label].filter(Boolean).join(' · ')} onClick={() => void jump()}>
        {showDots ? <span className="grid w-3 shrink-0 place-items-center -me-0.5">
          <TaskStatusDot status={status} />
        </span> : <TaskStatusDot status={status} className="absolute start-[11px] top-1/2 z-10 -translate-y-[10px]" />}
        <TabIdentity title={title} domain={domain} icon={(matches && tab.favIconUrl) || page.icon}
          domainClassName="text-[11px] @max-[20rem]/composer-disclosure:hidden" />
        {closed && <>
          <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground @max-[20rem]/composer-disclosure:hidden">{t('chat.composer.pages.reopen')}</span>
          <RotateCw aria-hidden="true" className="hidden size-3 shrink-0 text-muted-foreground @max-[20rem]/composer-disclosure:block" />
        </>}
      </button>
    </TooltipTrigger><TooltipContent className="max-w-72 break-all whitespace-pre-line">{details}</TooltipContent></Tooltip>
    <div className="flex shrink-0 items-center gap-0.5 opacity-75 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 @max-[18rem]/composer-disclosure:hidden">
      {actions.map(({ label, Icon, run, pressed, disabled }) => <Button key={Icon.displayName ?? label} type="button" variant="ghost" size="icon-xs"
        className="size-[22px] text-muted-foreground group-hover:text-foreground/85 hover:bg-background/80 hover:text-foreground dark:hover:bg-background/50"
        aria-pressed={pressed} disabled={disabled} title={label} aria-label={label} onClick={run}><Icon className={pressed ? 'size-[13px] fill-foreground text-foreground' : 'size-[13px]'} /></Button>)}
    </div>
    <ResponsiveOverflowMenu label={`${t('common.moreActions')} · ${title}`} fallbackRef={pageButtonRef}
      triggerClassName="hidden size-[22px] text-muted-foreground opacity-75 group-hover:opacity-100 group-hover:text-foreground/85 group-focus-within:opacity-100 hover:bg-background/80 hover:text-foreground dark:hover:bg-background/50 @max-[18rem]/composer-disclosure:inline-flex"
      onCloseAutoFocus={event => {
        const action = afterMenuClose.current;
        afterMenuClose.current = undefined;
        if (!action) return;
        event.preventDefault();
        action();
      }}>
      {actions.map(({ label, Icon, run, pressed, disabled, focusComposer }) => <DropdownMenuItem key={Icon.displayName ?? label} disabled={disabled}
        onSelect={() => {
          if (focusComposer) afterMenuClose.current = run;
          else run();
        }}>
        <Icon className={pressed ? 'fill-foreground text-foreground' : undefined} />{label}
      </DropdownMenuItem>)}
    </ResponsiveOverflowMenu>
  </li>;
}

export function ConversationWebPages({ sessionId, onOpenLibrary, draft, running, onReference, onPageSelected, disabled }: Omit<PageProps, 'page'> & { draft: string }) {
  const [enabled] = useStorageItem(showConversationPages, true);
  const live = useLiveTasks().find(task => task.sessionId === sessionId);
  const [saved, setSaved] = useState<ConversationPage[]>([]);
  const [approval, setApproval] = useState<ConversationPage>();
  const waitingTab = live?.waitingTab;
  const target = approval?.tabId === waitingTab ? approval : undefined;
  useEffect(() => {
    setApproval(undefined);
    if (!enabled || waitingTab === undefined) return;
    let current = true;
    void chrome.tabs.get(waitingTab).then(tab => {
      if (current) setApproval(approvalPage(tab));
    }).catch(() => undefined);
    return () => { current = false; };
  }, [enabled, waitingTab]);
  const [order, setOrder] = useState<string[]>([]);
  useEffect(() => {
    if (!sessionId || !enabled) return;
    const sub = liveQuery(async () => (await getSession(sessionId))?.webPages ?? []).subscribe(setSaved);
    return () => sub.unsubscribe();
  }, [enabled, sessionId]);
  const pages = useMemo(() => {
    const unique = new Map(saved.map(p => [pageKey(p), p]));
    for (const p of referencedPages(draft)) if (!unique.has(pageKey(p))) unique.set(pageKey(p), p);
    if (target && !saved.some(page => (page.boundTabId ?? page.tabId) === target.tabId && page.url === target.url)) {
      unique.set(pageKey(target), target);
    }
    return Array.from(unique.values());
  }, [draft, saved, target]);
  const ranked = useMemo(() => rankConversationPages(pages, running), [pages, running]);
  const bookmarks = usePageBookmarks(enabled && pages.length > 0);
  const statuses = livePageStatuses(ranked, live, target);
  const current = statuses.keys().next().value ?? ranked[0];
  if (!enabled || !current) return null;
  const status = statuses.get(current);
  const summary = status && status !== 'running' ? taskStatusLabel(status)
    : !running && current.status === 'done' ? t('chat.composer.pages.complete') : activity(current, running);
  // Keep visible rows under the pointer. Pages added after expansion follow in arrival order.
  const remaining = new Map(pages.map(page => [pageKey(page), page]));
  const sorted: ConversationPage[] = [];
  for (const key of order) {
    const page = remaining.get(key);
    if (page) sorted.push(page);
    remaining.delete(key);
  }
  sorted.push(...remaining.values());
  return <ComposerDisclosure title={t('chat.composer.pages.count', pages.length)}
    itemKeys={pages.map(pageKey)} dismissTitle={t('chat.composer.pages.hide')}
    dismissDescription={t('chat.composer.pages.hideDescription')}
    marker={<TaskStatusDot status={status} />}
    detail={`${summary} · ${current.title}`}
    // 首次批准后，临时网页可能先于记录落库消失。重挂时沿用用户展开时保存的顺序。
    defaultExpanded={order.length > 0}
    onExpand={open => setOrder(open ? ranked.map(pageKey) : [])}>
    <ul className="max-h-[min(10rem,18dvh)] space-y-px overflow-y-auto overscroll-contain">{sorted.map(page =>
      <PageRow key={pageKey(page)} status={statuses.get(page)} {...{ page, sessionId, bookmarks, onOpenLibrary, running, onReference, onPageSelected, disabled }} />)}</ul>
  </ComposerDisclosure>;
}
