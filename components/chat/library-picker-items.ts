import { isLibraryImportSnapshotPath } from '@/lib/agent/folder-attachment';
import { extractComposerDisplay, extractUserText, getAssistantText, getRawUserText } from '@/lib/agent/message-helpers';
import { getSessionLabels } from '@/lib/persistence/db';
import { listLatestLibraryEntries, listLibraryDirectory, listLibraryTree, type LibraryFileEntry } from '@/lib/library/files';
import { listLibraryFavorites } from '@/lib/library/favorites';
import { UPLOADS_ROOT, WORKSPACES_ROOT, vfsFileUrl } from '@/lib/persistence/vfs-paths';
import { t } from '@/lib/i18n';
import { vfs } from '@/lib/persistence/vfs';
import { snippetSourceLabel, type SnippetSource } from '@/lib/library/snippet';
import type { QuoteSource } from '@/lib/agent/quote-tokens';

type LibraryPick = { kind: 'file' | 'folder'; path: string; name: string }
  | { kind: 'snippet'; title: string; text: string; source?: QuoteSource; markdown?: boolean };
type Tab = 'latest' | 'favorites' | 'directory';
interface Item { id: string; label: string; source?: string; unsupported?: boolean; time?: number; pick: LibraryPick }
function rootLabel(path: string) {
  if (path === UPLOADS_ROOT) return t('vfs.library.uploads');
  if (path === WORKSPACES_ROOT) return t('vfs.library.workspaces');
}
/** 摘录来源的可回跳地址：web 用原网址，vfs 用文件预览地址，chat 无。 */
function snippetSourceUrl(source: SnippetSource): { url?: string } {
  if (source.kind === 'web') return { url: source.url };
  if (source.kind === 'vfs') {
    const url = vfsFileUrl(source.path);
    return url ? { url } : {};
  }
  return {};
}
function fileItem(file: Pick<LibraryFileEntry, 'name' | 'path' | 'isDirectory' | 'sessionTitle'> & {mtimeMs?: number}): Item {
  const { name, path, isDirectory, sessionTitle } = file;
  const workspace = isDirectory && path.slice(0, path.lastIndexOf('/')) === WORKSPACES_ROOT;
  return { id: path, label: rootLabel(path) || (workspace && sessionTitle) || name, source: sessionTitle, time: file.mtimeMs,
    pick: { kind: isDirectory ? 'folder' : 'file', path, name } };
}
async function loadItems(tab: Tab, directory: string, searching: boolean): Promise<Item[]> {
  if (tab === 'favorites' && !directory) {
    const favorites = await listLibraryFavorites();
    const times = new Map(await Promise.all(favorites.flatMap(f => f.kind === 'file' ? [vfs.lstat(f.path).then(s => [f.path, s.mtimeMs] as const, () => [f.path, undefined] as const)] : [])));
    const titles = new Map((await getSessionLabels([...new Set(favorites.flatMap(f => f.sessionId ? [f.sessionId] : []))])).map(s => [s.id, s.title]));
    return favorites.flatMap((f): Item[] => {
      const source = f.sessionId ? titles.get(f.sessionId) : undefined;
      if (f.kind === 'file') return [fileItem({ path: f.path, name: f.path.split('/').at(-1)!, isDirectory: 'isDirectory' in f && f.isDirectory === true, sessionTitle: source, mtimeMs: times.get(f.path) })];
      if (f.kind === 'snippet') return [{
        id: f.id, label: f.title, source: source || snippetSourceLabel(f.source), time: f.savedAt,
        pick: {
          kind: 'snippet', title: f.title, text: f.markdown ?? f.text, markdown: !!f.markdown,
          // web 来源带原网址；vfs 来源带文件预览地址（模型 / 用户都能回溯到文件）。
          source: {
            title: source || f.source.title,
            ...snippetSourceUrl(f.source),
          },
        },
      }];
      if (f.kind !== 'messages') return [];
      // The import contract is text-only. Reject the entire selection rather than
      // quietly forwarding only the turns/blocks that happen to have text.
      const lines = f.messages.map(m => {
        if (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'toolResult') return;
        // Private reasoning is not part of the visible assistant reply. All other
        // non-text blocks still prevent a text-only import of the selection.
        if (Array.isArray(m.content) && m.content.some(block => block.type !== 'text' &&
          !(m.role === 'assistant' && ['thinking', 'redacted_thinking'].includes(block.type)))) return;
        if (m.role === 'user') {
          const raw = getRawUserText(m);
          if (extractComposerDisplay(m)?.attachments?.length || /<(attachments|history-references|tab-reference-data)\b|⟦(?:cebian-|page \d+:cebian-)/u.test(raw)) return;
          const text = extractUserText(m);
          return text.trim() ? `User: ${text}` : undefined;
        }
        const text = m.role === 'assistant' ? getAssistantText(m) : m.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
        return text.trim() ? `${m.role === 'assistant' ? 'Assistant' : `Tool (${m.toolName})`}: ${text}` : undefined;
      });
      const unsupported = !lines.length || lines.includes(undefined) || !!Object.keys(f.files ?? {}).length;
      return [{ id: f.id, label: f.title, source, unsupported, time: f.savedAt,
        pick: { kind: 'snippet', title: f.title, text: unsupported ? '' : lines.join('\n\n') } }];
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
