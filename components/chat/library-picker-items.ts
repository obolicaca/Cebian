import { isLibraryImportSnapshotPath } from '@/lib/agent/folder-attachment';
import { extractUserText, getAssistantText } from '@/lib/agent/message-helpers';
import { displayQuotedText } from '@/lib/agent/quote-tokens';
import { describeTabReferences } from '@/lib/agent/tab-references';
import { getSessionLabels } from '@/lib/persistence/db';
import { listLatestLibraryEntries, listLibraryDirectory, listLibraryTree, type LibraryFileEntry } from '@/lib/library/files';
import { listLibraryFavorites } from '@/lib/library/favorites';
import { UPLOADS_ROOT, WORKSPACES_ROOT } from '@/lib/persistence/vfs-paths';
import { t } from '@/lib/i18n';

type LibraryPick = { kind: 'file' | 'folder'; path: string; name: string } | { kind: 'snippet'; title: string; text: string };
type Tab = 'latest' | 'favorites' | 'directory';
interface Item { id: string; label: string; source?: string; pick: LibraryPick }
function rootLabel(path: string) {
  if (path === UPLOADS_ROOT) return t('vfs.library.uploads');
  if (path === WORKSPACES_ROOT) return t('vfs.library.workspaces');
}
function fileItem(file: Pick<LibraryFileEntry, 'name' | 'path' | 'isDirectory' | 'sessionTitle'>): Item {
  const { name, path, isDirectory, sessionTitle } = file;
  const workspace = isDirectory && path.slice(0, path.lastIndexOf('/')) === WORKSPACES_ROOT;
  return { id: path, label: rootLabel(path) || (workspace && sessionTitle) || name, source: sessionTitle,
    pick: { kind: isDirectory ? 'folder' : 'file', path, name } };
}
async function loadItems(tab: Tab, directory: string, searching: boolean): Promise<Item[]> {
  if (tab === 'favorites' && !directory) {
    const favorites = await listLibraryFavorites();
    const titles = new Map((await getSessionLabels([...new Set(favorites.flatMap(f => f.sessionId ? [f.sessionId] : []))])).map(s => [s.id, s.title]));
    return favorites.flatMap((f): Item[] => {
      const source = f.sessionId ? titles.get(f.sessionId) : undefined;
      if (f.kind === 'file') return [fileItem({ path: f.path, name: f.path.split('/').at(-1)!, isDirectory: 'isDirectory' in f && f.isDirectory === true, sessionTitle: source })];
      if (f.kind !== 'messages') return [];
      const text = f.messages.flatMap(m => {
        if (m.role === 'toolResult') {
          const text = m.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
          return text.trim() ? [`Tool (${m.toolName}): ${text}`] : [];
        }
        if (m.role !== 'user' && m.role !== 'assistant') return [];
        const raw = m.role === 'user' ? extractUserText(m) : getAssistantText(m);
        const content = displayQuotedText(describeTabReferences(raw));
        return content.trim() ? [(m.role === 'user' ? 'User: ' : 'Assistant: ') + content] : [];
      }).join('\n\n');
      return [{ id: f.id, label: f.title, source, pick: { kind: 'snippet', title: f.title, text } }];
    });
  }
  const files = searching ? await listLibraryTree() : tab === 'latest' && !directory ? await listLatestLibraryEntries() : await listLibraryDirectory(directory || '/');
  return files.filter(f => {
    if (tab === 'latest' && isLibraryImportSnapshotPath(f.path)) return false;
    return tab !== 'favorites' || !searching || f.path.startsWith(directory + '/');
  }).map(fileItem);
}
function covers(item: Item, child: Item) {
  return item.pick.kind === 'folder' && child.pick.kind !== 'snippet' && child.pick.path.startsWith(item.pick.path + '/');
}
function toggle(items: Item[], item: Item) {
  if (items.some(i => i.id === item.id)) return items.filter(i => i.id !== item.id);
  if (items.some(i => covers(i, item))) return items;
  return [...items.filter(i => !covers(item, i)), item];
}
export { covers, loadItems, rootLabel, toggle };
export type { Item, LibraryPick, Tab };
