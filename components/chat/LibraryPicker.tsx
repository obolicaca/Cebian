import { useEffect, useRef, useState } from 'react';
import '@/components/layout/library-panel.css';
import { LibraryFilter } from '@/components/common/LibraryFilter';
import { MarkdownRenderer } from '@/components/common/MarkdownRenderer';
import { timeChoices, withinDays } from '@/lib/library/time-filter';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronRight, Folder, Bookmark, Search, X } from 'lucide-react';
import { browser } from 'wxt/browser';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { t } from '@/lib/i18n';
import { openExtensionTab } from '@/lib/browser/tab-actions';
import { fileOutputHash } from '@/lib/tools/file-output';
import { fileExtension, pickFileIcon } from '@/lib/ui/vfs-file-display';
import { covers, loadItems, rootLabel, toggle, type Item, type LibraryPick, type Tab } from './library-picker-items';

const tabs: Tab[] = ['latest', 'favorites', 'directory'];
const grid = 'library-picker-grid';
function typeLabel(pick: LibraryPick) {
  if (pick.kind === 'folder') return t('vfs.library.folder');
  if (pick.kind === 'snippet') return t(pick.source ? 'vfs.library.snippet' : 'vfs.library.message');
  const ext = fileExtension(pick.name);
  return ext ? '.' + ext : t('vfs.library.noExtension');
}
function timeLabel(time?: number) {
  if (time === undefined) return '—';
  const date = new Date(time);
  return date.toDateString() === new Date().toDateString() ? `${t('common.historyGroup.today')} ${date.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})}` : date.toLocaleDateString();
}
type Crumb = { path: string; label: string };
interface LibraryPickerProps { onClose: () => void; onConfirm: (picks: LibraryPick[]) => Promise<void> }
function LibraryPicker({ onClose, onConfirm }: LibraryPickerProps) {
  const [tab, setTab] = useState<Tab>('latest');
  const [trails, setTrails] = useState<Record<Tab, Crumb[]>>({ latest: [], favorites: [], directory: [] });
  const [query, setQuery] = useState('');
  const [type, setType] = useState('');
  const [days, setDays] = useState('');
  const [sort, setSort] = useState<'name'|'type'|'time'>('time');
  const [asc, setAsc] = useState(false);
  const [selection, setSelection] = useState<Item[]>([]);
  const [preview, setPreview] = useState<Item>();
  const [error, setError] = useState('');
  const [confirmFailed, setConfirmFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const trail = trails[tab], directory = trail.at(-1)?.path || '';
  const term = query.trim().toLocaleLowerCase(), searching = !!term;
  const scope = JSON.stringify([tab, directory, searching]);
  const [data, setData] = useState<{ scope: string; items: Item[]; failed?: boolean }>();
  useEffect(() => {
    let active = true;
    void loadItems(tab, directory, searching).then(items => { if (active) setData({ scope, items }); },
      () => { if (active) setData({ scope, items: [], failed: true }); });
    return () => { active = false; };
  }, [tab, directory, searching, scope]);
  function navigate(crumbs: Crumb[]) {
    setType(''); setDays('');
    setTrails(current => ({ ...current, [tab]: crumbs })); setQuery(''); setPreview(undefined); setError('');
  }
  function switchTab(next: Tab) { setTab(next); setQuery(''); setType(''); setDays(''); setPreview(undefined); setError(''); }
  async function open(item: Item) {
    const pick = item.pick;
    if (pick.kind === 'snippet') { setPreview(item); return; }
    if (pick.kind === 'folder') {
      // A search hit can be anywhere. Anchor navigation at the hit, not at an unrelated previous directory.
      navigate([...(searching ? [] : trail), { path: pick.path, label: item.label }]); return;
    }
    try { await openExtensionTab(browser.runtime.getURL('/vfs.html') + fileOutputHash(pick.path), {}); }
    catch { setError(`${item.label}: ${t('errors.openTabFailed')}`); }
  }
  async function confirm() {
    if (pending.current || !selection.length) return;
    pending.current = true; setBusy(true); setError('');
    try { await onConfirm(selection.map(item => item.pick)); onClose(); }
    catch (cause) { setConfirmFailed(true); setError(cause instanceof Error ? cause.message : t('vfs.library.actionFailed')); }
    finally { pending.current = false; setBusy(false); }
  }
  const types = [...new Set(data?.items.map(i => typeLabel(i.pick)))].sort();
  const matchesTime = withinDays(days);
  const items = data?.scope === scope ? data.items.filter(({ label, source, pick, time }) => (!type || typeLabel(pick) === type) && matchesTime(time) && (!term ||
    [label, source, pick.kind === 'snippet' ? pick.text : pick.path].some(v => v?.toLocaleLowerCase().includes(term)))).sort((a,b) => {
      if (sort === 'time' && (a.time === undefined || b.time === undefined)) return Number(a.time === undefined) - Number(b.time === undefined);
      const diff = sort === 'time' ? a.time! - b.time! : sort === 'type' ? typeLabel(a.pick).localeCompare(typeLabel(b.pick)) : a.label.localeCompare(b.label);
      return diff * (asc ? 1 : -1);
    }) : undefined;
  return <Dialog open onOpenChange={open => { if (!open && !pending.current) onClose(); }}>
    <DialogContent className="flex max-h-[85dvh] w-[36rem] min-w-0 flex-col gap-3 overflow-hidden p-4" aria-describedby={undefined}
      onKeyDown={e => e.stopPropagation()} onCloseAutoFocus={e => {
        const editor = document.querySelector<HTMLElement>('footer .cm-content[contenteditable="true"]');
        if (editor) { e.preventDefault(); editor.focus(); }
      }}>
      <DialogTitle className="pr-6">{t('chat.libraryPicker.title')}</DialogTitle>
      <fieldset disabled={busy} className="flex min-h-0 min-w-0 flex-col gap-2">
        <div className="flex gap-3 border-b" role="tablist" aria-label={t('vfs.library.title')}>
          {tabs.map((value, i) => <button key={value} type="button" role="tab" aria-selected={tab === value} tabIndex={tab === value ? 0 : -1}
            className="truncate border-b-2 border-transparent py-1.5 text-sm text-muted-foreground aria-selected:border-primary aria-selected:text-foreground" onClick={() => switchTab(value)}
            onKeyDown={e => { const n = e.key === 'ArrowRight' ? (i + 1) % 3 : e.key === 'ArrowLeft' ? (i + 2) % 3 : e.key === 'Home' ? 0 : e.key === 'End' ? 2 : -1;
              if (n !== -1) { e.preventDefault(); switchTab(tabs[n]); e.currentTarget.parentElement?.querySelectorAll('button')[n]?.focus(); } }}>
            {t(`vfs.library.tab.${value}`)}</button>)}
        </div>
        {preview?.pick.kind === 'snippet' ? <><Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setPreview(undefined)}>{t('common.back')}</Button>
          <strong className="truncate text-sm">{preview.label}</strong>
          <div className="max-h-[45dvh] overflow-auto break-words text-sm">
            {preview.pick.markdown ? <MarkdownRenderer content={preview.pick.text} />
              : <p className="whitespace-pre-wrap">{preview.unsupported ? t('chat.libraryPicker.unsupportedSnippet') : preview.pick.text}</p>}
          </div></> : <>
          <div className={grid}><div className="relative min-w-0"><Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"/><Input className="h-8 pl-8" type="search" value={query} onInput={e => setQuery(e.currentTarget.value)} aria-label={t('vfs.library.search')} placeholder={t('vfs.library.search')} /></div>
            <LibraryFilter aria-label={t('vfs.library.allTypes')} value={type} onChange={e=>setType(e.target.value)}><option value="">{t('vfs.library.allTypes')}</option>{types.map(v=><option key={v}>{v}</option>)}</LibraryFilter>
            <LibraryFilter aria-label={t('vfs.library.modifiedAt')} value={days} onChange={e=>setDays(e.target.value)}>{timeChoices().map(([v,label])=><option key={v} value={v}>{label}</option>)}</LibraryFilter></div>
          {trail.length > 0 && <nav aria-label={t('vfs.library.path')} className="flex shrink-0 items-center gap-1 overflow-x-auto text-xs">
            {[{ path: '', label: t(`vfs.library.tab.${tab}`) }, ...trail].map((c, i) => <span key={c.path} className="flex shrink-0 items-center gap-1">{i > 0 && <ChevronRight className="size-3"/>}<button type="button" className="max-w-40 truncate" onClick={() => navigate(trail.slice(0, i))}>{c.label}</button></span>)}
          </nav>}
          <div role="tabpanel" className="flex min-h-0 max-h-[48dvh] flex-col border-b border-border">
            <div className={`${grid} shrink-0 border-b border-border/70 pb-1.5 pr-1.5 text-xs text-muted-foreground`}>{(['name','type','time'] as const).map(key=>{
              const Glyph = key !== sort ? ArrowUpDown : asc ? ArrowUp : ArrowDown;
              return <Button key={key} size="xs" variant="ghost" className="min-w-0 justify-start px-0 text-start has-[>svg]:px-0" aria-pressed={key===sort} onClick={()=>{setAsc(key===sort ? !asc : key!=='time');setSort(key)}}>{t(key==='time'?'vfs.library.modifiedAt':`vfs.library.sort.${key}`)}<Glyph aria-hidden/></Button>;
            })}</div>
            <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] divide-y">
            {items?.map(item => {
              const pick = item.pick, inherited = selection.some(i => covers(i, item)), checked = inherited || selection.some(i => i.id === item.id);
              const Icon = pick.kind === 'snippet' ? Bookmark : pick.kind === 'folder' ? Folder : pickFileIcon(fileExtension(pick.name));
              return <div key={item.id} className={`${grid} py-1 hover:bg-accent/60 dark:hover:bg-accent`}><div className="flex min-w-0 items-center gap-2">
                {pick.kind !== 'snippet' && rootLabel(pick.path) ? <span className="w-4"/> : <Checkbox checked={checked} aria-label={item.label} disabled={inherited || (pick.kind === 'snippet' && !pick.text)}
                  onCheckedChange={() => setSelection(current => toggle(current, item))} />}
                <Icon size={18} strokeWidth={1.5} className={`shrink-0 ${pick.kind === 'folder' ? 'text-primary/80' : 'text-muted-foreground'}`}/>
                <div className="min-w-0 flex-1"><button type="button" title={item.label} className="block w-full truncate text-start text-sm font-medium" onClick={() => void open(item)}>{item.label}</button>
                  <div className="truncate text-xs text-muted-foreground" title={pick.kind === 'snippet' ? item.source : pick.path}>{item.unsupported ? t('chat.libraryPicker.unsupportedSnippet') : pick.kind === 'snippet' ? item.source : pick.path}</div></div>
              </div><span className="truncate text-xs text-muted-foreground">{typeLabel(pick)}</span><span className="truncate text-xs tabular-nums text-muted-foreground" title={item.time === undefined ? undefined : new Date(item.time).toLocaleString()}>{timeLabel(item.time)}</span></div>;
            })}
            {!items?.length && <p role="status" className="p-3 text-sm text-muted-foreground">{!items ? t('common.loading') : data?.failed ? t('vfs.library.actionFailed') : t('vfs.library.empty')}</p>}
            </div>
          </div></>}
      </fieldset>
      {error && <p role="alert" className="max-h-16 overflow-auto break-words text-xs text-destructive">{error}</p>}
      {confirmFailed && selection.length > 0 && <ul className="max-h-28 shrink-0 overflow-y-auto rounded-md border text-xs">
        {selection.map(item => {
          const label = item.pick.kind === 'snippet' ? item.label : item.pick.path;
          return <li key={item.id} className="flex items-center justify-between gap-2 px-2"><span className="truncate" title={label}>{label}</span>
            <Button type="button" variant="ghost" size="icon-xs" disabled={busy} title={label} aria-label={t('chat.libraryPicker.removePick', [label])}
              onClick={() => setSelection(current => current.filter(pick => pick.id !== item.id))}><X /></Button></li>;
        })}
      </ul>}
      <div className="flex flex-wrap items-center justify-end gap-2"><span aria-live="polite" className="mr-auto text-xs text-muted-foreground">{t('common.selectedCount', selection.length)}</span>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>{t('common.cancel')}</Button>
        <Button type="button" size="sm" disabled={busy || !selection.length} onClick={() => void confirm()}>{t('chat.libraryPicker.confirm')}</Button></div>
    </DialogContent></Dialog>;
}
export { LibraryPicker };
export type { LibraryPick };
