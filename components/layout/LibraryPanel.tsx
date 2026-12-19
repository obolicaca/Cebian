import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDown, ArrowLeft, ArrowUp, ArrowUpDown, Bookmark, ChevronRight, Copy, Download, Ellipsis,
  ExternalLink, Folder, Globe, History, Search, Upload, X,
} from 'lucide-react';
import { browser } from 'wxt/browser';
import { toast } from 'sonner';
import { HeaderDisplayActions, type HeaderDisplayActionsProps } from './HeaderDisplayActions';
import { LibraryUpload } from './LibraryUpload';
import { LibrarySnapshot } from './LibrarySnapshot';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuItem, DropdownMenuTrigger, OverflowMenuContent } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { t } from '@/lib/i18n';
import { unbookmarkPage } from '@/lib/ui/web-favorites';
import { copyText } from '@/lib/ui/clipboard';
import { formatBytes } from '@/lib/utils';
import { vfs } from '@/lib/persistence/vfs';
import { UPLOADS_ROOT, WORKSPACES_ROOT, isWithinPath, vfsFileUrl } from '@/lib/persistence/vfs-paths';
import { getSession, getSessionLabels } from '@/lib/persistence/db';
import { downloadFile } from '@/lib/browser/downloads';
import { createWebTab, openExtensionTab } from '@/lib/browser/tab-actions';
import { isOfficeDocument } from '@/lib/content/office-formats';
import { fileOutputHash } from '@/lib/tools/file-output';
import { getAssistantText, extractUserText } from '@/lib/agent/message-helpers';
import { zipDirectory, zipNameFor } from '@/lib/persistence/vfs-download';
import { fileExtension, parentOf, pickFileIcon } from '@/lib/ui/vfs-file-display';
import { LIBRARY_ROOTS, listLibraryDirectory, listLatestLibraryEntries, listLibraryTree, type LibraryFileEntry } from '@/lib/library/files';
import {
  listLibraryFavorites, removeLibraryFavorite, saveFileFavorite, subscribeLibraryFavorites, webFavoriteUrl, type LibraryFavorite,
} from '@/lib/library/favorites';
import { locateLibraryFile, resolveLibraryFileSource } from '@/lib/library/source';
import { snippetSourceLabel } from '@/lib/library/snippet';
import { libraryView, rememberLibraryTab, libraryTabs, librarySorts, type LibrarySort, type LibraryTab, type LibraryView } from '@/lib/library/view';
import { browsingScope, directoryCrumbs, openLibraryDirectory } from './LibraryBrowsing';
import './library-panel.css';
import { LibraryFilter } from '@/components/common/LibraryFilter';
import { timeChoices, withinDays } from '@/lib/library/time-filter';

interface LibraryPanelProps {
  view: LibraryView;
  onView: (view: LibraryView) => void;
  onClose: () => void;
  onSource: (sessionId: string, anchors: string[]) => void;
  displayActions: HeaderDisplayActionsProps;
}

interface LibraryRow {
  id: string;
  name: string;
  source: string;
  type: string;
  time?: number;
  size?: number;
  file?: LibraryFileEntry;
  favorite?: LibraryFavorite;
}

const noExtension = ':none';
const messageType = ':message';
const webType = ':web';
const snippetType = ':snippet';
const folderType = ':folder';

function librarySource(row: LibraryRow) {
  const favorite = row.favorite;
  if (favorite?.kind === 'snippet' && favorite.source.kind === 'web') return favorite.source;
  // VFS 摘录：来源即文件本身，点击跳回该文件的预览页。
  if (favorite?.kind === 'snippet' && favorite.source.kind === 'vfs') return favorite.source;
  const sessionId = favorite?.sessionId || row.file?.sessionId;
  const path = row.file?.path ?? favorite?.path;
  if (path && !LIBRARY_ROOTS.some(root => root === path)) {
    return { kind: 'file' as const, path, sessionId, localUpload: !!row.file?.localUpload || !sessionId };
  }
  if (!sessionId) return;
  const anchors = favorite?.kind === 'snippet' && favorite.source.kind === 'chat' ? [favorite.source.entryId] : favorite?.anchors ?? [];
  return { kind: 'chat' as const, sessionId, anchors };
}

function displayName(path: string, fallback: string): string {
  if (path === UPLOADS_ROOT) return t('vfs.library.uploads');
  if (path === WORKSPACES_ROOT) return t('vfs.library.workspaces');
  return fallback;
}

function formatType(type: string): string {
  if (type === noExtension) return t('vfs.library.noExtension');
  if (type === messageType) return t('vfs.library.message');
  if (type === webType) return t('vfs.library.webpage');
  if (type === snippetType) return t('vfs.library.snippet');
  if (type === folderType) return t('vfs.library.folder');
  return type;
}

function sortLabel(sort: LibrarySort, tab: LibraryTab): string {
  if (sort === 'time') return t(tab === 'favorites' ? 'vfs.library.savedAt' : 'vfs.library.modifiedAt');
  return t(`vfs.library.sort.${sort}`);
}

function fileSource(file: LibraryFileEntry): string {
  return file.localUpload || file.path === UPLOADS_ROOT ? t('vfs.library.localUpload') : file.sessionTitle ?? '';
}

function fileType(file: LibraryFileEntry): string {
  if (file.isDirectory) return folderType;
  const extension = fileExtension(file.name);
  return extension && !file.name.match(/^\.[^.]+$/u) ? '.' + extension : noExtension;
}

function toFileRow(file: LibraryFileEntry, favorite?: LibraryFavorite, inFavorites = false): LibraryRow {
  const name = file.isDirectory && parentOf(file.path) === WORKSPACES_ROOT ? file.sessionTitle || file.name : file.name;
  return {
    id: inFavorites ? favorite?.id ?? file.path : file.path, name: displayName(file.path, name), source: fileSource(file), type: fileType(file),
    time: inFavorites ? favorite?.savedAt ?? file.mtimeMs : file.mtimeMs, size: file.isDirectory ? undefined : file.size, file, favorite,
  };
}

function toFavoriteRow(favorite: LibraryFavorite, files: Map<string, LibraryFileEntry>, titles: Map<string, string>): LibraryRow {
  const file = favorite.path ? files.get(favorite.path) : undefined;
  if (file) return toFileRow(file, favorite, true);
  if (favorite.kind === 'web') return {
    id: favorite.id, name: favorite.title, favorite, time: favorite.savedAt, type: webType,
    source: favorite.sessionId ? titles.get(favorite.sessionId) || t('vfs.library.viewSource') : new URL(favorite.url).hostname,
  };
  if (favorite.kind === 'snippet') return {
    id: favorite.id, name: favorite.title, favorite, time: favorite.savedAt, type: snippetType,
    source: (favorite.sessionId && titles.get(favorite.sessionId)) || snippetSourceLabel(favorite.source),
  };
  const extension = fileExtension(favorite.title);
  return {
    id: favorite.id, name: favorite.title, source: favorite.sessionId ? titles.get(favorite.sessionId) ?? '' : '',
    time: favorite.savedAt, favorite,
    type: favorite.kind === 'file' ? (favorite.isDirectory ? folderType : extension ? '.' + extension : noExtension) : messageType,
  };
}

function compareRows(left: LibraryRow, right: LibraryRow, view: LibraryView): number {
  if (view.tab === 'directory' && view.directory === '/' && !view.query.trim() && !view.type) {
    const order = [...LIBRARY_ROOTS];
    return order.findIndex(path => path === left.id) - order.findIndex(path => path === right.id);
  }
  if (view.tab === 'directory' && view.sort === 'name' && Boolean(left.file?.isDirectory) !== Boolean(right.file?.isDirectory)) {
    return left.file?.isDirectory ? -1 : 1;
  }
  const a = left[view.sort];
  const b = right[view.sort];
  if ((a === undefined || a === '') !== (b === undefined || b === '')) {
    return a === undefined || a === '' ? 1 : -1;
  }
  const sign = view.direction === 'asc' ? 1 : -1;
  const comparison = typeof a === 'number' && typeof b === 'number'
    ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  return comparison * sign || left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
}

function rowMatches(row: LibraryRow, view: LibraryView): boolean {
  if (view.type && row.type !== view.type) return false;
  const query = view.query.trim().toLocaleLowerCase();
  if (!query) return true;
  if ([row.name, row.source, row.file?.path ?? ''].some(value => value.toLocaleLowerCase().includes(query))) return true;
  if (row.favorite?.kind === 'web') return row.favorite.url.toLocaleLowerCase().includes(query);
  if (row.favorite?.kind === 'snippet') {
    const { text, source } = row.favorite;
    const origin = source.kind === 'web' ? source.url : source.kind === 'vfs' ? source.path : '';
    return [text, source.title, origin].some(value => value.toLocaleLowerCase().includes(query));
  }
  return row.favorite?.messages?.some(message => {
    const text = message.role === 'user' ? extractUserText(message)
      : message.role === 'assistant' ? getAssistantText(message) : '';
    return text.toLocaleLowerCase().includes(query);
  }) ?? false;
}

function dateLabel(time: number | undefined, dateOnly = false): string {
  if (time === undefined) return '—';
  const date = new Date(time);
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const day = date.toDateString();
  const relative = day === today.toDateString() ? t('common.historyGroup.today')
    : day === yesterday.toDateString() ? t('vfs.library.yesterday') : '';
  if (dateOnly) return relative || date.toLocaleDateString();
  return relative ? relative + ' ' + date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
}

function useLibraryRows(view: LibraryView) {
  const [data, setData] = useState<{ files: LibraryFileEntry[]; favorites: LibraryFavorite[]; titles: Map<string, string>; pending: boolean; failed: boolean }>(
    { files: [], favorites: [], titles: new Map(), pending: true, failed: false },
  );
  const [revision, setRevision] = useState(0);
  const lastScope = useRef('');
  const scope = browsingScope(view);
  const latest = view.tab === 'latest' ? 'latest' : undefined;

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setRevision(value => value + 1), 80);
    };
    const stopVfs = vfs.onChange(refresh);
    const stopFavorites = subscribeLibraryFavorites(refresh);
    return () => { clearTimeout(timer); stopVfs(); stopFavorites(); };
  }, []);

  useEffect(() => {
    let active = true;
    if (lastScope.current !== scope) {
      setData(previous => ({ ...previous, pending: true, failed: false }));
    }
    const read = scope === 'latest' ? listLatestLibraryEntries()
      : scope === 'tree' || scope === 'favorites' ? listLibraryTree(latest) : listLibraryDirectory(scope, latest);
    void Promise.all([
      read,
      listLibraryFavorites(),
    ]).then(async ([files, favorites]) => {
      const sessionIds = [...new Set(favorites.flatMap(item => item.sessionId ? [item.sessionId] : []))];
      const titles = new Map((await getSessionLabels(sessionIds)).map(row => [row.id, row.title]));
      if (active) {
        lastScope.current = scope;
        setData({ files, favorites, titles, pending: false, failed: false });
      }
    }).catch(() => {
      if (active) setData(previous => ({ ...previous, pending: false, failed: true }));
    });
    return () => { active = false; };
  }, [scope, latest, revision]);
  return data;
}

function LibraryPanel({ view, onView, onClose, onSource, displayActions }: LibraryPanelProps) {
  const { files, favorites, titles, pending, failed } = useLibraryRows(view);
  const [upload, setUpload] = useState<'files' | 'folder'>();
  const [days, setDays] = useState('');
  const [locateRevision, setLocateRevision] = useState(0);
  const previewTab = useRef<number | undefined>(undefined);
  const sourceRequest = useRef(0);
  const scroll = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const viewRef = useRef(view);
  viewRef.current = view;
  const enteredRoot = useRef('');
  const selected = favorites.find(item => item.id === view.selected && item.kind !== 'file' && item.kind !== 'web');

  useEffect(() => () => { sourceRequest.current++; }, []);

  useLayoutEffect(() => {
    if (!pending && scroll.current && !opened.current) {
      scroll.current.scrollTop = view.scroll;
      opened.current = true;
    }
  }, [pending, view.scroll]);

  const filesByPath = useMemo(() => new Map(files.map(file => [file.path, file])), [files]);
  const favoritesByPath = useMemo(() => new Map(favorites.flatMap(favorite => favorite.path ? [[favorite.path, favorite] as const] : [])), [favorites]);
  const available = useMemo(() => {
    if (view.tab === 'favorites' && view.directory === '/') return favorites.map(favorite => toFavoriteRow(favorite, filesByPath, titles));
    return files.filter(file => {
      if (view.tab === 'latest') return true;
      if (view.tab === 'favorites') return file.path.startsWith(view.directory + '/');
      if (view.query.trim()) return true;
      if (view.type) return view.directory === '/' || file.path.startsWith(view.directory + '/');
      return parentOf(file.path) === view.directory;
    }).map(file => toFileRow(file, favoritesByPath.get(file.path)));
  }, [favorites, favoritesByPath, files, filesByPath, titles, view.tab, view.query, view.type, view.directory]);
  const types = [...new Set([...(view.type ? [view.type] : []), ...available.map(row => row.type)])].sort();
  const matchesTime = withinDays(days);
  const rows = available.filter(row => rowMatches(row, view) && matchesTime(row.file?.mtimeMs ?? row.time)).sort((a, b) => compareRows(a, b, view));
  const groups: { name: string; rows: LibraryRow[] }[] = [];
  const groupByDate = view.tab === 'latest' && view.sort === 'time' && days !== '1' && days !== 'yesterday';
  for (const row of rows) {
    const name = groupByDate ? dateLabel(row.time, true) : '';
    if (groups.at(-1)?.name === name) groups.at(-1)?.rows.push(row);
    else groups.push({ name, rows: [row] });
  }

  function change(next: LibraryView, restore = false) {
    sourceRequest.current++;
    if (scroll.current) scroll.current.scrollTop = restore ? next.scroll : 0;
    onView(next);
  }

  function selectTab(tab: LibraryTab) {
    rememberLibraryTab(tab);
    change(libraryView(tab));
  }

  function showFavorite(id: string, filePath?: string) {
    const next = { ...libraryView('favorites'), selected: id };
    rememberLibraryTab('favorites');
    change(next);
    if (filePath) void preview(filePath);
  }

  function showLatest(path?: string) {
    rememberLibraryTab('latest');
    const next = libraryView('latest');
    if (path) next.selected = path;
    change(next);
  }

  function openDirectory(path: string) {
    if (view.directory === '/' || view.query.trim()) enteredRoot.current = path;
    change(openLibraryDirectory(view, path));
  }

  async function preview(path: string) {
    if (isOfficeDocument(path) && fileExtension(path) !== 'pdf') {
      await download(path, path.split('/').at(-1) ?? path);
      return;
    }
    const url = browser.runtime.getURL('/vfs.html') + fileOutputHash(path);
    try {
      const window = await browser.windows.getCurrent();
      const existing = previewTab.current === undefined ? undefined : await browser.tabs.get(previewTab.current).catch(() => undefined);
      if (existing?.id !== undefined && existing.windowId === window.id && existing.url?.startsWith(browser.runtime.getURL('/vfs.html'))) {
        if (existing.url === url) {
          await browser.tabs.reload(existing.id);
          await browser.tabs.update(existing.id, { active: true });
        } else {
          await browser.tabs.update(existing.id, { url, active: true });
        }
      } else {
        previewTab.current = await openExtensionTab(url, { windowId: window.id });
      }
    } catch {
      toast.error(t('errors.openTabFailed'));
    }
  }

  function showFileDirectory(path: string) {
    rememberLibraryTab('directory');
    setDays('');
    change({ ...libraryView('directory'), directory: parentOf(path), selected: path });
    setLocateRevision(revision => revision + 1);
  }

  async function openWebPage(link: string) {
    const url = webFavoriteUrl(link);
    if (!url) return toast.error(t('errors.openTabFailed'));
    try { await createWebTab({ url, active: true }); }
    catch { toast.error(t('errors.openTabFailed')); }
  }

  async function jump(row: LibraryRow, preferDirectory = false) {
    const source = librarySource(row);
    if (!source) return;
    const request = ++sourceRequest.current;
    if (source.kind === 'web') {
      await openWebPage(source.url);
      return;
    }
    if (source.kind === 'vfs') {
      // 文件可能已被移动 / 删除：先确认存在再跳预览，缺失时如实提示。
      const exists = await vfs.exists(source.path).catch(() => false);
      if (request !== sourceRequest.current) return;
      const url = exists ? vfsFileUrl(source.path) : undefined;
      if (!url) {
        toast.error(t('vfs.library.sourceMissing'));
        return;
      }
      try {
        const window = await browser.windows.getCurrent();
        await openExtensionTab(url, { windowId: window.id });
      } catch {
        toast.error(t('errors.openTabFailed'));
      }
      return;
    }
    if (source.kind === 'file') {
      const destination = preferDirectory ? await locateLibraryFile(source.path)
        : await resolveLibraryFileSource(source.path, source.sessionId, source.localUpload);
      if (request !== sourceRequest.current) return;
      if (destination?.kind === 'directory') showFileDirectory(destination.path);
      else if (destination?.kind === 'chat') onSource(destination.sessionId, destination.anchors);
      else toast.error(t('vfs.library.sourceMissing'));
      return;
    }
    const session = await getSession(source.sessionId).catch(() => undefined);
    if (request !== sourceRequest.current) return;
    if (session) onSource(source.sessionId, source.anchors);
    else toast.error(t('vfs.library.sourceMissing'));
  }

  async function download(path: string, name: string, isDirectory = false) {
    try {
      const bytes = isDirectory ? await zipDirectory(path) : await vfs.readFile(path);
      const blob = new Blob([bytes as BlobPart], { type: isDirectory ? 'application/zip' : 'application/octet-stream' });
      await downloadFile(isDirectory ? zipNameFor(path) : name, blob, blob.type);
    } catch {
      toast.error(t('vfs.library.actionFailed'));
    }
  }

  async function toggleFavorite(row: LibraryRow) {
    try {
      if (row.favorite) {
        if (row.favorite.kind === 'web') await unbookmarkPage(row.favorite);
        else await removeLibraryFavorite(row.favorite.id);
        if (selected?.id === row.favorite.id) change({ ...view, selected: undefined }, true);
        return;
      }
      if (!row.file) return;
      const favorite = await saveFileFavorite(row.file.path);
      toast.success(t('vfs.library.saved'), {
        action: { label: t('vfs.library.viewFavorite'), onClick: () => showFavorite(favorite.id, row.file?.isDirectory ? undefined : row.file?.path) },
      });
    } catch {
      toast.error(t('vfs.library.actionFailed'));
    }
  }

  function openRow(row: LibraryRow) {
    if (row.favorite?.kind === 'web') void openWebPage(row.favorite.url);
    else if (row.file?.isDirectory) openDirectory(row.file.path);
    else if (row.file) {
      onView({ ...view, selected: row.id, scroll: scroll.current?.scrollTop ?? view.scroll });
      void preview(row.file.path);
    } else if (row.favorite?.kind === 'file') toast.error(t('vfs.library.fileMissing'));
    else if (row.favorite) onView({ ...view, selected: row.id, scroll: scroll.current?.scrollTop ?? view.scroll });
  }

  function closeDetail() {
    opened.current = false;
    onView({ ...view, selected: undefined });
  }

  function rowMenu(row: LibraryRow): ReactNode {
    const source = librarySource(row);
    const web = source?.kind === 'web';
    const vfsSnippet = source?.kind === 'vfs';
    const inWorkspaces = vfsSnippet && isWithinPath(source.path, WORKSPACES_ROOT);
    const bookmark = row.favorite?.kind === 'web' ? row.favorite : undefined;
    const directory = source?.kind === 'file' && source.localUpload;
    return <DropdownMenu>
      <DropdownMenuTrigger asChild><Button size="icon-xs" variant="ghost"
        className="text-muted-foreground"
        aria-label={t('vfs.library.rowMore', [row.name])}><Ellipsis /></Button></DropdownMenuTrigger>
      <OverflowMenuContent align="end">
        {bookmark && <DropdownMenuItem onSelect={() => void openWebPage(bookmark.url)}>
          <ExternalLink />{t('vfs.library.viewWebSource')}
        </DropdownMenuItem>}
        {source && <DropdownMenuItem onSelect={() => void jump(row)}>
          {web ? <ExternalLink /> : directory || vfsSnippet ? <Folder /> : <History />}
          {t(web ? 'vfs.library.viewWebSource' : directory || inWorkspaces ? 'vfs.library.locate' : vfsSnippet ? 'vfs.library.viewFileSource' : 'vfs.library.viewSource')}
        </DropdownMenuItem>}
        {(row.favorite || (row.file && !LIBRARY_ROOTS.some(root => root === row.file?.path))) && <DropdownMenuItem onSelect={() => void toggleFavorite(row)}>
          <Bookmark />{t(row.favorite ? 'vfs.library.removeFavorite' : 'vfs.library.favorite')}
        </DropdownMenuItem>}
        {bookmark && <DropdownMenuItem onSelect={() => void copyText(bookmark.url)}>
          <Copy />{t('chat.composer.pages.copy')}
        </DropdownMenuItem>}
        {row.file && <>
          {row.file.path !== WORKSPACES_ROOT && <DropdownMenuItem onSelect={() => void download(row.file!.path, row.file!.name, row.file!.isDirectory)}>
            <Download />{t(row.file.isDirectory ? 'vfs.library.downloadFolder' : 'common.download')}</DropdownMenuItem>}
          <DropdownMenuItem onSelect={() => { void copyText(row.file!.path).then(ok => {
            if (ok) toast.success(t('vfs.library.pathCopied'));
          }); }}><Copy />{t('vfs.library.copyPath')}</DropdownMenuItem>
          {source?.kind === 'file' && !directory && <DropdownMenuItem onSelect={() => void jump(row, true)}>
            <Folder />{t('vfs.library.locate')}
          </DropdownMenuItem>}
        </>}
      </OverflowMenuContent>
    </DropdownMenu>;
  }

  useEffect(() => {
    if (pending || !view.selected) return;
    const row = Array.from(scroll.current?.querySelectorAll<HTMLElement>('[data-library-row]') ?? [])
      .find(element => element.dataset.libraryRow === view.selected);
    row?.scrollIntoView({ block: 'nearest' });
  }, [pending, rows.length, view.selected, view.tab, locateRevision]);

  return <section aria-label={t('vfs.library.title')} data-panel-overlay="" className="absolute inset-0 z-40 flex flex-col bg-background text-foreground library-panel">
    <header className="flex min-h-14 shrink-0 items-center gap-2 border-b border-border px-5 py-4">
      <Button size="icon-xs" variant="ghost" aria-label={t('common.back')} onClick={selected ? closeDetail : onClose}>
        <ArrowLeft className="size-5" />
      </Button>
      <h1 className="flex-1 truncate text-sm font-semibold">{t(selected ? 'vfs.library.savedContent' : 'vfs.library.title')}</h1>
      <HeaderDisplayActions {...displayActions} />
    </header>
    {selected ? <div key={selected.id} className="min-h-0 w-full max-w-4xl flex-1 self-center overflow-auto px-5">
      <div className="flex flex-wrap items-center gap-2 border-b border-border py-4">
        <h2 className="flex-1 break-words font-semibold">{selected.title}</h2>
        {(selected.sessionId || selected.kind === 'snippet') && <Button size="sm" variant="ghost"
          title={selected.kind === 'snippet'
            ? selected.source.kind === 'web' ? selected.source.url
            : selected.source.kind === 'vfs' ? selected.source.path : undefined
            : undefined}
          onClick={() => void jump(toFavoriteRow(selected, filesByPath, titles))}>
          {selected.kind === 'snippet' && selected.source.kind === 'web'
            ? <><ExternalLink />{t('vfs.library.viewWebSource')}</>
            : selected.kind === 'snippet' && selected.source.kind === 'vfs'
            ? <><Folder />{t(isWithinPath(selected.source.path, WORKSPACES_ROOT) ? 'vfs.library.locate' : 'vfs.library.viewFileSource')}</>
            : <><History />{t('vfs.library.viewSource')}</>}
        </Button>}
      </div>
      <LibrarySnapshot favorite={selected} onPreview={path => void preview(path)}
        onDownload={(path, name) => void download(path, name)} />
    </div> : <>
      <div className="mx-5 flex items-center justify-between gap-2 border-b border-border">
        <nav aria-label={t('vfs.library.title')} className="automatic-tasks-tabs pt-2 text-sm font-medium">
          {libraryTabs.map(tab => <button key={tab} type="button" aria-pressed={view.tab === tab} onClick={() => selectTab(tab)}>
            {t(`vfs.library.tab.${tab}`)}
          </button>)}
        </nav>
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button size="sm" variant="outline"><Upload />{t('vfs.library.upload')}</Button></DropdownMenuTrigger>
          <OverflowMenuContent align="end">
            <DropdownMenuItem onSelect={() => setUpload('files')}><Upload />{t('chat.composer.uploadFile')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setUpload('folder')}><Folder />{t('chat.composer.uploadFolder')}</DropdownMenuItem>
          </OverflowMenuContent>
        </DropdownMenu>
      </div>
      <div className="flex flex-wrap items-center gap-2 px-5 py-3">
        <div className="relative min-w-28 flex-1">
          <Search aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" value={view.query} aria-label={t('vfs.library.search')} placeholder={t('vfs.library.search')}
            className="h-8 pl-8 pr-8 [&::-webkit-search-cancel-button]:appearance-none"
            onChange={event => change({ ...view, query: event.target.value, selected: undefined, scroll: 0 })} />
          {view.query && <Button size="icon-xs" variant="ghost" className="absolute right-1 top-1/2 -translate-y-1/2"
            aria-label={t('vfs.library.clearSearch')} onClick={() => change({ ...view, query: '', scroll: 0 })}><X /></Button>}
        </div>
        <LibraryFilter aria-label={t('vfs.library.allTypes')} value={view.type}
          onChange={event => change({ ...view, type: event.target.value, scroll: 0 })}>
          <option value="">{t('vfs.library.allTypes')}</option>
          {types.map(type => <option value={type} key={type}>{formatType(type)}</option>)}
        </LibraryFilter>
        <LibraryFilter aria-label={t('vfs.library.modifiedAt')} value={days} onChange={event=>{setDays(event.target.value);change({...view,scroll:0});}}>{timeChoices().map(([v,label])=><option value={v} key={v}>{label}</option>)}</LibraryFilter>
        <label className="library-sort-select relative inline-grid size-8 place-items-center rounded-md border border-input">
          <ArrowUpDown className="size-4" aria-hidden />
          <select className="absolute inset-0 size-full cursor-pointer opacity-0" value={view.sort + ':' + view.direction}
            aria-label={t('vfs.library.sort.title')} onChange={event => {
              const [sort, direction] = event.target.value.split(':') as [LibrarySort, LibraryView['direction']];
              change({ ...view, sort, direction, scroll: 0 });
            }}>
            {librarySorts.flatMap(sort => (['asc', 'desc'] as const).map(direction =>
              <option key={sort + direction} value={sort + ':' + direction}>{sortLabel(sort, view.tab)} · {t(`vfs.library.sort.${direction}`)}</option>))}
          </select>
        </label>
      </div>
      <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto px-5 pb-5" onScroll={event => {
        const top = event.currentTarget.scrollTop;
        if (top !== viewRef.current.scroll) onView({ ...viewRef.current, scroll: top });
      }}>
        {view.directory !== '/' && !view.query.trim() && <nav aria-label={t('vfs.library.path')}
          className="mb-2 flex flex-wrap items-center gap-1 text-sm text-muted-foreground">
          <Button size="sm" variant="ghost" onClick={() => openDirectory('/')}>{t(`vfs.library.tab.${view.tab}`)}</Button>
          {directoryCrumbs(view, enteredRoot.current).map(path => {
            const parts = path.slice(1).split('/');
            const name = parts.at(-1)!;
            const label = displayName(path, parts.length === 2 && parts[0] === 'workspaces' ? filesByPath.get(path)?.sessionTitle || files.find(file => file.sessionId === name)?.sessionTitle || name : name);
            return <span key={path} className="inline-flex min-w-0 max-w-full items-center gap-1" title={label}><ChevronRight className="size-3 shrink-0" />
              {path === view.directory ? <span className="truncate" aria-current="location">{label}</span>
                : <Button size="sm" variant="ghost" className="min-w-0" onClick={() => openDirectory(path)}><span className="truncate">{label}</span></Button>}
            </span>;
          })}
        </nav>}
        {pending ? <p className="py-10 text-center text-sm text-muted-foreground" role="status">{t('common.loading')}</p>
          : failed ? <p className="py-10 text-center text-sm text-muted-foreground" role="alert">{t('vfs.library.actionFailed')}</p>
          : !rows.length ? <p className="py-10 text-center text-sm text-muted-foreground">{t('vfs.library.empty')}</p> : <>
            <div className="library-columns library-grid pb-2 text-xs text-muted-foreground">
              {librarySorts.map(sort => {
                const Glyph = view.sort === sort ? (view.direction === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
                return <Button key={sort} size="xs" variant="ghost"
                  className={`min-w-0 justify-start px-0 text-start has-[>svg]:px-0 ${sort === 'name' ? 'library-name-heading' : ''}`}
                  aria-pressed={view.sort === sort} onClick={() => change({ ...view, sort, scroll: 0,
                    direction: view.sort === sort ? (view.direction === 'asc' ? 'desc' : 'asc') : sort === 'time' || sort === 'size' ? 'desc' : 'asc',
                  })}>{sortLabel(sort, view.tab)}<Glyph aria-hidden /></Button>;
              })}
            </div>
            <div className={view.tab === 'directory' && !view.query && !view.type ? 'library-directory-rows rounded-lg' : 'border-b border-border'}>
              {groups.map(group => <section key={group.name}>
                {group.name && group.name !== t('common.historyGroup.today') && <h2 className="border-t border-border py-2 text-xs font-medium text-muted-foreground">{group.name}</h2>}
                {group.rows.map(row => {
                  const snippet = row.favorite?.kind === 'snippet' ? row.favorite : undefined;
                  const Glyph = row.type === webType ? Globe : row.file?.isDirectory ? Folder : row.type === messageType || snippet ? Bookmark : pickFileIcon(fileExtension(row.name));
                  const path = row.file?.path;
                  const source = row.source || (view.query.trim() && path ? parentOf(path) : '');
                  const destination = librarySource(row);
                  const sourceLabel = source || (destination?.kind === 'file' && destination.localUpload
                    ? t('vfs.library.locate') : destination?.kind === 'vfs' ? t('vfs.library.viewFileSource') : t('vfs.library.viewSource'));
                  const sourceTitle = destination?.kind === 'web' ? destination.url : row.favorite?.path || path || sourceLabel;
                  const sourceButton = (className: string) => <button type="button"
                    className={`${className} min-w-0 truncate rounded-sm text-xs text-muted-foreground decoration-muted-foreground/50 underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring`}
                    title={sourceTitle} onClick={() => void jump(row)}>{sourceLabel}</button>;
                  const metadata = path === UPLOADS_ROOT || path === WORKSPACES_ROOT ? path
                    : [formatType(row.type), destination ? '' : source, row.time === undefined ? '' : dateLabel(row.time)].filter(Boolean).join(' · ');
                  return <div key={row.id} data-library-row={row.id} className={`library-grid library-row group border-border hover:bg-accent/40 ${view.selected === row.id ? 'bg-accent/50' : ''}`}>
                    <div className="min-w-0 py-2.5">
                      <button type="button" title={row.favorite?.kind === 'web' ? row.favorite.url : view.query.trim() && path ? path : row.name}
                        className="library-name w-full min-w-0 rounded-md focus-visible:outline-2 focus-visible:outline-ring" onClick={() => openRow(row)}>
                        <Glyph className={`size-[18px] shrink-0 ${row.file?.isDirectory ? 'text-primary/80' : 'text-muted-foreground'}`} strokeWidth={1.5} />
                        <span className="truncate text-sm font-medium">{row.name}</span>
                      </button>
                      <div className="library-narrow-meta library-name-meta flex min-w-0 items-center gap-1.5 pt-0.5 text-xs text-muted-foreground">
                        {destination && sourceButton('max-w-[60%] shrink-0 text-start')}
                        <span className="min-w-0 truncate">{metadata}</span>
                      </div>
                    </div>
                    {destination ? sourceButton('library-cell')
                      : <span className="library-cell truncate text-xs text-muted-foreground" title={row.file?.path}>{source || row.file?.path || '—'}</span>}
                    <span className="library-cell truncate text-xs text-muted-foreground">{formatType(row.type)}</span>
                    <span className="library-cell truncate text-xs tabular-nums text-muted-foreground">{dateLabel(row.time)}</span>
                    <span className="library-cell truncate text-xs tabular-nums text-muted-foreground">{row.size === undefined ? '—' : formatBytes(row.size)}</span>
                    {rowMenu(row)}
                  </div>;
                })}
              </section>)}
            </div>
          </>}
      </div>
    </>}
    {upload && <LibraryUpload kind={upload} initial={view.tab === 'directory' ? view.directory : '/'}
      onClose={() => setUpload(undefined)} onLatest={showLatest} />}
  </section>;
}

export { LibraryPanel };
