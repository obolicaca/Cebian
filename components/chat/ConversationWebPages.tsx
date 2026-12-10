import { useEffect, useMemo, useState } from 'react';
import { liveQuery } from 'dexie';
import { AtSign, CornerDownRight, Copy } from 'lucide-react';
import { toast } from 'sonner';
import { useStorageItem } from '@/hooks/useStorageItem';
import { pageKey, rankConversationPages, referencedPages, type ConversationPage } from '@/lib/agent/conversation-pages';
import { getSession } from '@/lib/persistence/db';
import { showConversationPages } from '@/lib/persistence/storage';
import { t } from '@/lib/i18n';
import { copyText } from '@/lib/ui/clipboard';
import { Button } from '@/components/ui/button';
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

type PageProps = { disabled: boolean; page: ConversationPage; sessionId?: string | null; onPageSelected?: (page: ConversationPage, reboundFrom: number) => void; running: boolean; onReference: (page: ConversationPage, continueHere: boolean) => void };
function PageRow({ page, onPageSelected, running, onReference, disabled }: PageProps) {
  const [tab, setTab] = useState<chrome.tabs.Tab | null>();
  const id = page.boundTabId ?? page.tabId;
  useEffect(() => {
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
  const details = [title, page.url, activity(page, running), page.operation === 'reference' ? '' : page.operation,
    closed ? t('chat.composer.pages.closed') : ''].filter(Boolean).join('\n');
  async function jump() {
    try {
      const opened = await openTabReference(ref);
      if (opened !== undefined && opened !== id) onPageSelected?.({ ...page, tabId: opened }, page.tabId);
    } catch { toast.error(t('errors.openTabFailed')); }
  }
  return <li className="flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5">
    <Tooltip><TooltipTrigger asChild>
      <button type="button" className="chat-menu-text flex min-w-0 flex-1 items-center gap-2.5 rounded text-left hover:bg-accent/50"
        aria-label={closed ? `${t('chat.composer.pages.reopen')} · ${title}` : title} onClick={() => void jump()}>
        <TabIdentity title={title} domain={domain} icon={(matches && tab.favIconUrl) || page.icon} />
        {closed && <span className="shrink-0 text-xs text-muted-foreground">{t('chat.composer.pages.reopen')}</span>}
      </button>
    </TooltipTrigger><TooltipContent className="max-w-72 break-all whitespace-pre-line">{details}</TooltipContent></Tooltip>
    {[
      { label: t('chat.composer.pages.copy'), Icon: Copy, run: () => void copyText(page.url) },
      { label: t('chat.composer.pages.quote'), Icon: AtSign, run: () => onReference(ref, false) },
      { label: t('chat.composer.pages.continue'), Icon: CornerDownRight, run: () => onReference(ref, true) },
    ].map(({ label, Icon, run }) => <Button key={label} type="button" variant="ghost" size="icon-xs" className="size-6 shrink-0" disabled={disabled && Icon !== Copy} title={label} aria-label={label} onClick={run}><Icon className="size-3.5" /></Button>)}
  </li>;
}

export function ConversationWebPages({ sessionId, draft, running, onReference, onPageSelected, disabled }: Omit<PageProps, 'page'> & { draft: string }) {
  const [enabled] = useStorageItem(showConversationPages, true);
  const [saved, setSaved] = useState<ConversationPage[]>([]);
  const [order, setOrder] = useState<string[]>([]);
  useEffect(() => {
    if (!sessionId || !enabled) return;
    const sub = liveQuery(async () => (await getSession(sessionId))?.webPages ?? []).subscribe(setSaved);
    return () => sub.unsubscribe();
  }, [enabled, sessionId]);
  const pages = useMemo(() => {
    const unique = new Map(saved.map(p => [pageKey(p), p]));
    for (const p of referencedPages(draft)) if (!unique.has(pageKey(p))) unique.set(pageKey(p), p);
    return Array.from(unique.values());
  }, [draft, saved]);
  const ranked = useMemo(() => rankConversationPages(pages, running), [pages, running]);
  const current = ranked[0];
  if (!enabled || !current) return null;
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
    detail={`${!running && current.status === 'done' ? t('chat.composer.pages.complete') : activity(current, running)} · ${current.title}`}
    onExpand={open => setOrder(open ? ranked.map(pageKey) : [])}>
    <ul className="max-h-[min(10rem,18dvh)] space-y-1 overflow-y-auto overscroll-contain">{sorted.map(page =>
      <PageRow key={pageKey(page)} {...{ page, running, onReference, onPageSelected, disabled }} />)}</ul>
  </ComposerDisclosure>;
}
