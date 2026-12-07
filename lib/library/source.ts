import { projectEntries } from '@/lib/agent/session-projection';
import { getToolCalls } from '@/lib/agent/message-helpers';
import { getSession, sessionTreeDb } from '@/lib/persistence/db';
import { DexieSessionRepo } from '@/lib/persistence/session-tree';
import type { Entry } from '@/lib/shims/pi-harness/session/types';
import { readFileOutput } from '@/lib/tools/file-output';
import { TOOL_FS_CREATE_FILE } from '@/lib/tools/names';

function findFileAnchors(entries: readonly Entry[], sessionId: string, path: string): string[] {
  const { messages, entryIds } = projectEntries(entries);
  const calls = new Map<string, string>();
  const anchors: string[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.role === 'assistant') {
      for (const call of getToolCalls(message)) calls.set(call.id, entryIds[index]);
    }
    if (message.role !== 'toolResult' || message.isError) continue;
    const written = readFileOutput(message, sessionId);
    const detail = message.details as { writtenPath?: unknown } | undefined;
    if (written !== path && (message.toolName !== TOOL_FS_CREATE_FILE || detail?.writtenPath !== path)) continue;
    anchors.unshift(calls.get(message.toolCallId) ?? entryIds[index]);
  }
  return anchors;
}

async function libraryFileAnchors(sessionId: string, path: string): Promise<string[]> {
  const session = await getSession(sessionId);
  if (!session || session.treeMigrationFailed) return [];
  const tree = await new DexieSessionRepo(sessionTreeDb).open(session);
  const active = findFileAnchors(await tree.findEntriesOnBranch({ order: 'oldestFirst' }), sessionId, path);
  const historical = active.length ? [] : findFileAnchors(await tree.findEntries({ order: 'oldestFirst' }), sessionId, path);
  return [...new Set([...active, ...historical])];
}

export { libraryFileAnchors };
