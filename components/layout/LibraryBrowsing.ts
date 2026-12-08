import type { LibraryView } from '@/lib/library/view';

/** Absolute paths are direct listings; named scopes are virtual library views. */
export function browsingScope(view: LibraryView): string {
  if (view.tab === 'favorites' && view.directory === '/') return 'favorites';
  if (view.query.trim() || (view.tab === 'directory' && view.type)) return 'tree';
  if (view.tab === 'latest' && view.directory === '/') return 'latest';
  return view.directory;
}

export function openLibraryDirectory(view: LibraryView, directory: string): LibraryView {
  return { ...view, directory, query: '', type: '', selected: undefined, scroll: 0 };
}

export function directoryCrumbs(view: LibraryView, enteredRoot: string): string[] {
  const parts = view.directory.split('/').filter(Boolean);
  const paths = parts.map((_, index) => '/' + parts.slice(0, index + 1).join('/'));
  if (view.tab === 'directory') return paths;
  const start = paths.indexOf(enteredRoot);
  return paths.slice(start >= 0 ? start : 1);
}
