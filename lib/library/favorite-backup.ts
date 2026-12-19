import { isSafeRelPath } from '@/lib/persistence/vfs';
import { UPLOADS_ROOT, WORKSPACES_ROOT, normalizePath } from '@/lib/persistence/vfs-paths';
import { isValidSessionId } from '@/lib/utils';
import { isSnapshotSource, type Assets } from './favorite-assets';
import type { LibraryFavorite } from './favorites';
import { isSnippetSource } from './snippet';

type BackupFavorite = { favorite: LibraryFavorite; assets: Assets };
const webIdentityPrefix = 'web:';

function assetKey(id: string, source: string): string {
  return `library-assets/${id}${source}`;
}

function isSessionId(id: unknown): id is string {
  return typeof id === 'string' && !id.includes('/') && isSafeRelPath(id);
}

function isLibraryFilePath(path: string): boolean {
  return path.startsWith('/') && isSafeRelPath(path.slice(1)) &&
    (path.startsWith(UPLOADS_ROOT + '/') || path.startsWith(WORKSPACES_ROOT + '/'));
}

function webFavoriteUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password)
      return parsed.href;
  } catch {
    return undefined;
  }
}

function favoriteIdentity(favorite: LibraryFavorite): string {
  if (favorite.kind === 'web') {
    const url = webFavoriteUrl(favorite.url);
    if (!url) throw new Error('Invalid web favorite URL');
    return webIdentityPrefix + url;
  }
  if (favorite.kind === 'file') return favorite.path;
  if (favorite.kind === 'conversation') return JSON.stringify(['conversation', favorite.sessionId]);
  if (favorite.kind === 'snippet') {
    const { source, text } = favorite;
    const origin = source.kind === 'web' ? [source.url]
      : source.kind === 'vfs' ? [normalizePath(source.path)]
      : [source.sessionId, source.entryId];
    return JSON.stringify(['snippet', source.kind, ...origin, text.replace(/\r\n/g, '\n')]);
  }
  return JSON.stringify(['messages', favorite.sessionId, [...new Set(favorite.anchors)].sort()]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFavorite(value: unknown): value is LibraryFavorite {
  if (!isRecord(value) || !isValidSessionId(value.id) || typeof value.title !== 'string' ||
      typeof value.savedAt !== 'number' || !Number.isFinite(value.savedAt) || 'files' in value ||
      (value.runId !== undefined && typeof value.runId !== 'string')) return false;
  if (value.kind === 'file') {
    return typeof value.path === 'string' && isLibraryFilePath(value.path) &&
      (value.sessionId === undefined || isSessionId(value.sessionId)) &&
      value.messages === undefined && value.anchors === undefined;
  }
  if (value.kind === 'web') {
    return typeof value.url === 'string' && !!webFavoriteUrl(value.url) &&
      (value.sessionId === undefined || isSessionId(value.sessionId)) &&
      Object.keys(value).every(key => ['kind', 'id', 'title', 'savedAt', 'url', 'sessionId', 'runId'].includes(key));
  }
  if (value.kind === 'snippet') {
    return isSnippetSource(value.source) && typeof value.text === 'string' && !!value.text.trim()
      && (value.markdown === undefined || typeof value.markdown === 'string')
      && value.sessionId === (value.source.kind === 'chat' ? value.source.sessionId : undefined)
      && value.path === undefined && value.messages === undefined && value.anchors === undefined;
  }
  if (value.kind !== 'conversation' && value.kind !== 'messages') return false;
  return isSessionId(value.sessionId) && value.path === undefined &&
    Array.isArray(value.messages) && value.messages.every(message => isRecord(message) && typeof message.role === 'string') &&
    Array.isArray(value.anchors) && value.anchors.every(anchor => typeof anchor === 'string' && !!anchor.trim()) &&
    (value.kind !== 'messages' || (value.messages.length > 0 && value.anchors.length > 0));
}

function validateFavorites(value: unknown, files: Record<string, Uint8Array>): value is BackupFavorite[] {
  if (!Array.isArray(value)) return false;
  const ids = new Set<string>();
  const identities = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry) || !isFavorite(entry.favorite) || !isRecord(entry.assets)) return false;
    const { favorite, assets } = entry;
    const identity = favoriteIdentity(favorite);
    if (ids.has(favorite.id) || identities.has(identity)) return false;
    ids.add(favorite.id);
    identities.add(identity);
    for (const [path, kind] of Object.entries(assets)) {
      if (favorite.kind === 'file' || favorite.kind === 'snippet' || favorite.kind === 'web' || !isSnapshotSource(path, favorite.sessionId) ||
          (kind !== 'file' && kind !== 'directory') ||
          (kind === 'file' && !Object.hasOwn(files, assetKey(favorite.id, path)))) return false;
      for (let separator = path.lastIndexOf('/'); separator > 0; separator = path.lastIndexOf('/', separator - 1)) {
        if (assets[path.slice(0, separator)] === 'file') return false;
      }
    }
  }
  return true;
}

export type { BackupFavorite };
export { assetKey, favoriteIdentity, isLibraryFilePath, isSessionId, validateFavorites, webFavoriteUrl, webIdentityPrefix };
