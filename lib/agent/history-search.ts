import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { taskDb } from '@/lib/persistence/task-db';
import { getSession, getSessionMutations } from '@/lib/persistence/db';
import { extractComposerDisplay, extractUserText, getAssistantText } from './message-helpers';
import { displayQuotedText } from './quote-tokens';
import { describeTabReferences } from './tab-references';

export function normalizeSearchText(value: string): string {
  return value.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
}

export function findMissingSearchTerms(text: string, terms: string[]): string[] {
  const normalized = normalizeSearchText(text);
  return terms.filter((term) => !normalized.includes(term));
}

export type HistoryScope = 'ordinary' | 'task' | 'archived';

export async function matchesHistoryContent(
  sessionId: string, missingTerms: string[], scope: HistoryScope = 'ordinary',
): Promise<boolean> {
  const session = await getSession(sessionId);
  if (!session) return false;
  if (scope === 'archived') {
    if (session.archivedAt == null) return false;
  } else {
    const isTask = session.origin === 'task' || (await taskDb.runs.where('sessionId').equals(sessionId).count()) > 0;
    if (isTask !== (scope === 'task')) return false;
  }

  // Search every saved branch directly from the log. Opening a session tree can repair its log.
  const messages = session.treeMigrationFailed
    ? session.messages ?? []
    : (await getSessionMutations(sessionId)).flatMap(({ mutation }) =>
        mutation?.kind === 'entry' && mutation.entry?.type === 'message' ? [mutation.entry.message] : [],
      );

  for (const message of messages) {
    const text = searchableText(message);
    if (text === undefined) continue;
    missingTerms = findMissingSearchTerms(text, missingTerms);
    if (!missingTerms.length) return true;
  }
  return false;
}

function searchableText(message: AgentMessage): string | undefined {
  if (message?.role === 'user') {
    const content = Array.isArray(message.content) ? message.content.filter((block) => block && typeof block === 'object') : message.content;
    const userMessage = content === message.content ? message : { ...message, content };
    const text = extractComposerDisplay(userMessage)?.text ?? extractUserText(userMessage);
    return displayQuotedText(describeTabReferences(text));
  }
  if (message?.role === 'assistant' && Array.isArray(message.content)) {
    return getAssistantText({ ...message, content: message.content.filter(Boolean) });
  }
}
