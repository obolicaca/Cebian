import { safePageUrl } from '@/lib/agent/conversation-pages';
import { hasForbiddenPathSegment, normalizePath } from '@/lib/persistence/vfs-paths';
import { isValidSessionId } from '@/lib/utils';

export type SnippetSource =
  | { kind: 'web'; url: string; title: string }
  | { kind: 'chat'; sessionId: string; entryId: string; title: string }
  | { kind: 'vfs'; path: string; title: string };

/** vfs 摘录来源的路径守卫：绝对、非根、无 NUL / 原型链污染段（目录也可，点击回定位）。 */
function isVfsSnippetPath(path: unknown): path is string {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) return false;
  if (hasForbiddenPathSegment(path)) return false;
  return normalizePath(path) !== '/';
}

export function isSnippetSource(value: unknown): value is SnippetSource {
  if (!value || typeof value !== 'object') return false;
  const source = value as Partial<SnippetSource>;
  if (typeof source.title !== 'string' || !source.title.trim()) return false;
  if (source.kind === 'web') return safePageUrl(source.url);
  if (source.kind === 'vfs') return isVfsSnippetPath(source.path);
  return source.kind === 'chat' && isValidSessionId(source.sessionId) && typeof source.entryId === 'string' && !!source.entryId.trim();
}

export function snippetSourceLabel(source: SnippetSource): string {
  if (source.kind === 'web') return new URL(source.url).hostname;
  if (source.kind === 'vfs') return source.path;
  return source.title;
}
