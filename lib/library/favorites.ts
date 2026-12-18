import type { AgentMessage } from '@earendil-works/pi-agent-core';
import Dexie, { type EntityTable } from 'dexie';
import { projectEntries } from '@/lib/agent/session-projection';
import { sanitizeAgentMessages } from '@/lib/agent/message-helpers';
import { DexieSessionRepo } from '@/lib/persistence/session-tree';
import { getSession, sessionTreeDb } from '@/lib/persistence/db';
import { taskDb, taskHistoryMeta } from '@/lib/persistence/task-db';
import { archiveAssets, archivePath, removeArchive, type Assets } from './favorite-assets';
import { normalizePath, vfs } from '@/lib/persistence/vfs';
import {
  assetKey, favoriteIdentity, isLibraryFilePath, isSessionId, validateFavorites,
  webFavoriteUrl, webIdentityPrefix, type BackupFavorite,
} from './favorite-backup';
import { isSnippetSource, type SnippetSource } from './snippet';
import { compactTabText } from '@/lib/agent/tab-references';
import { UPLOADS_ROOT, WORKSPACES_ROOT } from '@/lib/persistence/vfs-paths';

type FavoriteBase = {
  id: string;
  title: string;
  savedAt: number;
  sessionId?: string;
  runId?: string;
};

type FileFavorite = FavoriteBase & {
  kind: 'file';
  isDirectory?: true;
  path: string;
  messages?: never;
  anchors?: never;
  files?: never;
};

type SnapshotFavorite = FavoriteBase & {
  kind: 'messages' | 'conversation';
  path?: never;
  sessionId: string;
  messages: AgentMessage[];
  anchors: string[];
  files?: Record<string, string>;
};

type TextFavorite = FavoriteBase & {
  path?: never;
  messages?: never;
  anchors?: never;
  files?: never;
};

type SnippetFavorite = TextFavorite & {
  kind: 'snippet';
  text: string;
  markdown?: string;
  source: SnippetSource;
};

type WebFavorite = TextFavorite & { kind: 'web'; url: string };

type MessageFavoriteInput = Pick<SnapshotFavorite, 'sessionId' | 'messages' | 'anchors'> & { title?: string };

type FavoriteRow = {
  favorite: LibraryFavorite;
  archive?: { id: string; assets: Assets };
  identity: string;
  id: string;
};

const db = new Dexie('cebian-library') as Dexie & {
  favorites: EntityTable<FavoriteRow, 'id'>;
};
db.version(1).stores({ favorites: 'id,&identity' });

const changedMessage = 'cebian:library:favorites:changed';
const listeners = new Set<() => void>();
let pending: Promise<unknown> = Promise.resolve();

async function serialize<T>(operation: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks) return navigator.locks.request('cebian:library:favorites', operation);
  const result = pending.then(operation);
  pending = result.catch(() => undefined);
  return result;
}

function notify() {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.warn('[library] favorite listener failed', error);
    }
  }
}

function publish() {
  notify();
  try {
    void chrome.runtime.sendMessage({ type: changedMessage }).catch(() => undefined);
  } catch {
    // 扩展页关闭时 IPC 可能失效，持久化已完成。
  }
}

function under(path: string, root: string): boolean {
  return path.startsWith(root + '/');
}

function fileFavorite(path: string, id: string, savedAt: number, isDirectory = false): FileFavorite {
  const segments = path.split('/');
  const sessionId = under(path, WORKSPACES_ROOT) && segments.length > 3 ? segments[2] : undefined;
  return { kind: 'file', ...(isDirectory && { isDirectory: true as const }), id, path, savedAt, title: segments.at(-1)!, ...(sessionId && { sessionId }) };
}

async function followRename(oldPath: string, newPath: string) {
  if (!isLibraryFilePath(newPath) && newPath !== UPLOADS_ROOT && newPath !== WORKSPACES_ROOT) return false;
  return db.transaction('rw', db.favorites, async () => {
    const rows = await db.favorites.toArray();
    const byPath = new Map(rows.flatMap(row => row.favorite.kind === 'file' ? [[row.favorite.path, row] as const] : []));
    let changed = false;
    for (const { favorite } of rows) {
      if (favorite.kind !== 'file') continue;
      const { path, id, savedAt } = favorite;
      if (path !== oldPath && !under(path, oldPath)) continue;
      const nextPath = newPath + path.slice(oldPath.length);
      if (!isLibraryFilePath(nextPath) || nextPath === path) continue;
      const previous = byPath.get(nextPath);
      if (previous) await db.favorites.delete(previous.id);
      await db.favorites.put({ id, identity: nextPath, favorite: fileFavorite(nextPath, id, savedAt, favorite.isDirectory) });
      changed = true;
    }
    return changed;
  });
}

chrome.runtime.onMessage.addListener((message: unknown) => {
  if (typeof message === 'object' && message && 'type' in message && message.type === changedMessage) notify();
  return false;
});

vfs.onChange(event => {
  if (event.kind === 'rename' && typeof event.oldPath === 'string') {
    void serialize(() => followRename(event.oldPath, event.path)).then(changed => {
      if (changed) publish();
      else if (isLibraryFilePath(event.oldPath) || isLibraryFilePath(event.path)) notify();
    }).catch(error => console.warn('[library] could not update favorite paths', error));
  } else if (isLibraryFilePath(event.path) || event.path === UPLOADS_ROOT || event.path === WORKSPACES_ROOT) {
    notify();
  }
});

function newestFirst(a: LibraryFavorite, b: LibraryFavorite) {
  return b.savedAt - a.savedAt || a.id.localeCompare(b.id);
}

async function listLibraryFavorites(): Promise<LibraryFavorite[]> {
  return serialize(async () => (await db.favorites.toArray())
    .map(publicFavorite)
    .sort(newestFirst));
}

/** 轻量级计数：仅查 IndexedDB 行数，不反序列化消息快照内容。 */
async function countLibraryFavorites(): Promise<number> {
  return serialize(() => db.favorites.count());
}

async function listWebFavorites(): Promise<WebFavorite[]> {
  return serialize(async () => (await db.favorites.where('identity').startsWith(webIdentityPrefix).toArray())
    .flatMap(({ favorite }) => favorite.kind === 'web' ? [favorite] : [])
    .sort(newestFirst));
}

async function saveFileFavorite(rawPath: string): Promise<LibraryFavorite> {
  const path = normalizePath(rawPath);
  if (!isLibraryFilePath(path)) throw new Error('File is outside the library');
  return serialize(async () => {
    const existing = await db.favorites.where('identity').equals(path).first();
    if (existing) return existing.favorite;
    const stat = await vfs.lstat(path);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error('Favorite must reference a regular file or directory');
    const favorite = fileFavorite(path, crypto.randomUUID(), Date.now(), stat.isDirectory());
    await db.favorites.add({ id: favorite.id, identity: path, favorite });
    publish();
    return favorite;
  });
}

async function removeLibraryFavorite(id: string): Promise<void> {
  await serialize(async () => {
    const row = await db.favorites.get(id);
    if (!row) return;
    await db.favorites.delete(id);
    if (row.archive) await removeArchive(row.archive.id);
    publish();
  });
}

function subscribeLibraryFavorites(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publicFavorite({ favorite, archive }: FavoriteRow): LibraryFavorite {
  if (!archive || !favorite.messages) return favorite;
  const files = Object.fromEntries(Object.keys(archive.assets)
    .map(source => [source, archivePath(archive.id, source)]));
  return { ...favorite, files };
}

async function saveSnapshot(
  kind: SnapshotFavorite['kind'],
  sessionId: string,
  identity: string,
  getInput: (row: Awaited<ReturnType<typeof getSession>>) => Promise<MessageFavoriteInput>,
): Promise<LibraryFavorite> {
  return serialize(async () => {
    const existing = await db.favorites.where('identity').equals(identity).first();
    if (existing) return publicFavorite(existing);
    const session = await getSession(sessionId);
    const { title, anchors, messages } = await getInput(session);
    const run = await taskDb.runs.where('sessionId').equals(sessionId).first();
    const sessionTitle = session && taskHistoryMeta(session, run).title;
    const id = crypto.randomUUID();
    try {
      const assets = await archiveAssets(messages, sessionId, id);
      const row: FavoriteRow = {
        id, identity,
        favorite: {
          id, kind, sessionId, title: title?.trim() || sessionTitle || sessionId,
          savedAt: Date.now(), anchors, messages, ...(run && { runId: run.id }),
        },
        ...(Object.keys(assets).length > 0 && { archive: { id, assets } }),
      };
      await db.favorites.add(row);
      publish();
      return publicFavorite(row);
    } catch (error) {
      await removeArchive(id);
      throw error;
    }
  });
}

async function saveMessageFavorite(input: MessageFavoriteInput): Promise<LibraryFavorite> {
  const { sessionId, title } = input;
  const anchors = [...new Set(input.anchors)];
  if (!isSessionId(sessionId) ||
      !input.messages.length || !anchors.length || anchors.some(anchor => !anchor.trim())) {
    throw new Error('A message favorite requires a session and completed message anchors');
  }
  const messages = structuredClone(input.messages);
  const identity = JSON.stringify(['messages', sessionId, [...anchors].sort()]);
  return saveSnapshot('messages', sessionId, identity, async () => ({ sessionId, title, anchors, messages }));
}

async function saveSnippetFavorite(input: Pick<SnippetFavorite, 'text' | 'markdown' | 'source'>): Promise<SnippetFavorite> {
  const { text, source, markdown } = input;
  if (!text.trim() || !isSnippetSource(source)) throw new Error('A snippet requires selected text and its source');
  const favorite: SnippetFavorite = {
    kind: 'snippet', id: crypto.randomUUID(), title: compactTabText(text, 64), savedAt: Date.now(),
    text, source, ...(markdown?.trim() && { markdown }),
    ...(source.kind === 'chat' && { sessionId: source.sessionId }),
  };
  return saveTextFavorite(favorite);
}

async function saveWebFavorite(input: Pick<WebFavorite, 'url' | 'title' | 'sessionId'>): Promise<WebFavorite> {
  const url = webFavoriteUrl(input.url);
  const { sessionId } = input;
  if (!url || (sessionId !== undefined && !isSessionId(sessionId))) throw new Error('Invalid web favorite');
  return saveTextFavorite({
    kind: 'web', id: crypto.randomUUID(), savedAt: Date.now(), url, title: input.title.trim() || url,
    ...(sessionId && { sessionId }),
  });
}

async function restoreWebFavorite(favorite: WebFavorite): Promise<WebFavorite> {
  if (!validateFavorites([{ favorite, assets: {} }], {})) throw new Error('Invalid web favorite');
  return saveTextFavorite(favorite);
}

function saveTextFavorite(favorite: SnippetFavorite): Promise<SnippetFavorite>;
function saveTextFavorite(favorite: WebFavorite): Promise<WebFavorite>;
async function saveTextFavorite(favorite: SnippetFavorite | WebFavorite) {
  const identity = favoriteIdentity(favorite);
  return serialize(async () => {
    const saved = await db.transaction('rw', db.favorites, async () => {
      const existing = await db.favorites.where('identity').equals(identity).first();
      if (existing?.favorite.kind === favorite.kind) return existing.favorite;
      await db.favorites.add({ id: favorite.id, identity, favorite });
      return favorite;
    });
    if (saved === favorite) publish();
    return saved;
  });
}

async function saveConversationFavorite(sessionId: string): Promise<LibraryFavorite> {
  if (!isSessionId(sessionId)) throw new Error('Invalid conversation ID');
  const identity = JSON.stringify(['conversation', sessionId]);
  return saveSnapshot('conversation', sessionId, identity, async row => {
    if (!row) throw new Error('Conversation is no longer available');
    if (row.treeMigrationFailed) {
      return { sessionId, anchors: [], messages: sanitizeAgentMessages(row.messages) };
    }
    // 每次重新打开已提交的树，使收藏读取的是这一刻的活动分支。
    const tree = await new DexieSessionRepo(sessionTreeDb).open(row);
    const { messages, entryIds } = projectEntries(await tree.findEntriesOnBranch({ order: 'oldestFirst' }));
    return { sessionId, anchors: entryIds, messages: sanitizeAgentMessages(messages) };
  });
}

async function collectLibraryFavorites(): Promise<{
  records: BackupFavorite[];
  files: Record<string, Uint8Array>;
}> {
  return serialize(async () => {
    const records: BackupFavorite[] = [];
    const files: Record<string, Uint8Array> = {};
    for (const { favorite, archive } of await db.favorites.toArray()) {
      const assets = archive?.assets ?? {};
      records.push({ favorite, assets });
      if (!archive) continue;
      for (const [source, kind] of Object.entries(assets)) {
        const path = archivePath(archive.id, source);
        if (kind === 'directory') {
          if (!(await vfs.lstat(path)).isDirectory()) throw new Error(`Missing snapshot directory: ${path}`);
        } else {
          files[assetKey(favorite.id, source)] = (await vfs.readFile(path)) as unknown as Uint8Array;
        }
      }
    }
    return { records, files };
  });
}

async function restoreLibraryFavorites(
  records: BackupFavorite[],
  files: Record<string, Uint8Array>,
  strategy: 'merge' | 'replace',
): Promise<void> {
  await serialize(async () => {
    const bookmarks = records.filter(({ favorite }) => favorite.kind === 'web');
    if (!validateFavorites(bookmarks, files)) throw new Error('Invalid web favorites in backup');
    const previous = await db.favorites.toArray();
    const ids = new Set(previous.map(row => row.id));
    const identities = new Set(previous.map(row => row.identity));
    const staged: FavoriteRow[] = [];
    try {
      for (const { favorite, assets } of records) {
        const { id } = favorite;
        const identity = favoriteIdentity(favorite);
        if (strategy === 'merge' && (ids.has(id) || identities.has(identity))) continue;
        if (favorite.kind === 'web') {
          staged.push({ id, identity, favorite: { ...favorite, url: webFavoriteUrl(favorite.url)! } });
          continue;
        }
        const archive = Object.keys(assets).length ? { id: crypto.randomUUID(), assets } : undefined;
        staged.push({ id, identity, favorite, archive });
        if (!archive) continue;
        for (const [source, kind] of Object.entries(assets)) {
          const destination = archivePath(archive.id, source);
          if (kind === 'directory') await vfs.mkdir(destination, { recursive: true });
          else await vfs.writeFile(destination, files[assetKey(id, source)]);
        }
      }
      if (staged.some(row => row.archive)) await vfs.flush();
      await db.transaction('rw', db.favorites, async () => {
        if (strategy === 'replace') await db.favorites.clear();
        await db.favorites.bulkAdd(staged);
      });
    } catch (error) {
      for (const row of staged) if (row.archive) await removeArchive(row.archive.id);
      throw error;
    }
    if (strategy === 'replace') {
      for (const row of previous) if (row.archive) await removeArchive(row.archive.id);
    }
    if (staged.length || (strategy === 'replace' && previous.length)) publish();
  });
}

type LibraryFavorite = FileFavorite | SnapshotFavorite | SnippetFavorite | WebFavorite;

export type { LibraryFavorite, WebFavorite };
export { listWebFavorites, restoreWebFavorite, saveWebFavorite, webFavoriteUrl };
export { countLibraryFavorites, listLibraryFavorites, removeLibraryFavorite, saveConversationFavorite, saveFileFavorite, saveMessageFavorite, saveSnippetFavorite, subscribeLibraryFavorites };

export { collectLibraryFavorites, restoreLibraryFavorites };
