import { safePageUrl } from '@/lib/agent/conversation-pages';
import { isValidSessionId } from '@/lib/utils';

export type SnippetSource =
  | { kind: 'web'; url: string; title: string }
  | { kind: 'chat'; sessionId: string; entryId: string; title: string };

export function isSnippetSource(value: unknown): value is SnippetSource {
  if (!value || typeof value !== 'object') return false;
  const source = value as Partial<SnippetSource>;
  if (typeof source.title !== 'string' || !source.title.trim()) return false;
  return source.kind === 'web' ? safePageUrl(source.url)
    : source.kind === 'chat' && isValidSessionId(source.sessionId) && typeof source.entryId === 'string' && !!source.entryId.trim();
}

export function snippetSourceLabel(source: SnippetSource): string {
  return source.kind === 'web' ? new URL(source.url).hostname : source.title;
}
