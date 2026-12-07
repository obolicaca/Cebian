type LibraryTab = 'latest' | 'favorites' | 'directory';
type LibrarySort = 'name' | 'source' | 'type' | 'time' | 'size';
type LibraryDirection = 'asc' | 'desc';

interface LibraryView {
  tab: LibraryTab;
  directory: string;
  query: string;
  type: string;
  sort: LibrarySort;
  direction: LibraryDirection;
  selected?: string;
  scroll: number;
}

const tabPreference = 'cebian.library.lastTab';
const libraryTabs: LibraryTab[] = ['latest', 'favorites', 'directory'];
const librarySorts: LibrarySort[] = ['name', 'source', 'type', 'time', 'size'];

function libraryView(tab: LibraryTab): LibraryView {
  return { tab, directory: '/', query: '', type: '', sort: tab === 'directory' ? 'name' : 'time',
    direction: tab === 'directory' ? 'asc' : 'desc', scroll: 0 };
}

function initialLibraryView(): LibraryView {
  try {
    const tab = localStorage.getItem(tabPreference);
    if (libraryTabs.includes(tab as LibraryTab)) return libraryView(tab as LibraryTab);
  } catch {
    // A restricted context can still open the default view.
  }
  return libraryView('latest');
}

function rememberLibraryTab(tab: LibraryTab): void {
  try {
    localStorage.setItem(tabPreference, tab);
  } catch {
    // Persistence of this view preference is optional.
  }
}

function parseLibraryView(value: string | null | undefined): LibraryView | undefined {
  if (!value || value.length > 8192) return;
  try {
    const parsed: Partial<LibraryView> = JSON.parse(value);
    if (!parsed || !libraryTabs.includes(parsed.tab as LibraryTab)) return;
    const view = libraryView(parsed.tab as LibraryTab);
    if (typeof parsed.directory === 'string' && (parsed.directory === '/' ||
        /^\/(uploads|workspaces)(\/|$)/.test(parsed.directory)) &&
        !parsed.directory.split('/').some(part => part === '..' || part === '.')) view.directory = parsed.directory;
    if (typeof parsed.query === 'string') view.query = parsed.query.slice(0, 256);
    if (typeof parsed.type === 'string') view.type = parsed.type.slice(0, 128);
    if (librarySorts.includes(parsed.sort as LibrarySort)) view.sort = parsed.sort as LibrarySort;
    if (parsed.direction === 'asc' || parsed.direction === 'desc') view.direction = parsed.direction;
    if (typeof parsed.selected === 'string') view.selected = parsed.selected.slice(0, 2048);
    if (typeof parsed.scroll === 'number' && Number.isFinite(parsed.scroll)) view.scroll = Math.max(0, parsed.scroll);
    return view;
  } catch {
    return undefined;
  }
}

export { initialLibraryView, libraryView, libraryTabs, librarySorts, parseLibraryView, rememberLibraryTab };
export type { LibrarySort, LibraryTab, LibraryView };
