import { projectEntries } from '@/lib/agent/session-projection';
import { writtenFile } from '@/lib/agent/conversation-turns';
import { extractFolderAttachments, getToolCalls } from '@/lib/agent/message-helpers';
import { isFolderRelativePath } from '@/lib/agent/folder-attachment';
import { getSession, sessionTreeDb } from '@/lib/persistence/db';
import { DexieSessionRepo } from '@/lib/persistence/session-tree';
import { normalizePath, vfs } from '@/lib/persistence/vfs';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import type { Entry } from '@/lib/shims/pi-harness/session/types';
import { readFileOutput } from '@/lib/tools/file-output';
import { TOOL_FS_CREATE_FILE, TOOL_FS_DELETE, TOOL_FS_EDIT_FILE, TOOL_FS_MKDIR, TOOL_FS_RENAME } from '@/lib/tools/names';

type FileEvent =
  | { kind: 'written'; path: string; anchor: string }
  | { kind: 'attached'; path: string }
  | { kind: 'deleted'; path: string }
  | { kind: 'renamed'; from: string; to: string };

function within(path: string, parent: string) {
  return path === parent || path.startsWith(parent + '/');
}

function findFileOrigin(entries: readonly Entry[], sessionId: string, path: string, followMoves: boolean) {
  const { messages, entryIds } = projectEntries(entries);
  const calls = new Map<string, { entryId: string; name: string; path: string; args: Record<string, unknown> }>();
  const events: FileEvent[] = [];
  const workspace = workspaceRootForSession(sessionId);
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user') {
      for (const { workspacePath } of extractFolderAttachments(message)) {
        if (isFolderRelativePath(workspacePath)) events.push({ kind: 'attached', path: `${workspace}/${workspacePath}` });
      }
    }
    if (message.role === 'assistant') {
      for (const call of getToolCalls(message)) {
        calls.set(call.id, { entryId: entryIds[index], name: call.name, args: call.arguments ?? {},
          path: typeof call.arguments?.outputPath === 'string' ? call.arguments.outputPath : '' });
      }
    }
    if (message.role !== 'toolResult' || message.isError || message.toolName === TOOL_FS_EDIT_FILE) continue;
    const call = calls.get(message.toolCallId);
    if (message.toolName === TOOL_FS_RENAME && call?.name === TOOL_FS_RENAME) {
      const { old_path: from, new_path: to } = call.args;
      if (typeof from === 'string' && from.startsWith('/') && typeof to === 'string' && to.startsWith('/')) {
        events.push({ kind: 'renamed', from: normalizePath(from), to: normalizePath(to) });
      }
      continue;
    }
    if (message.toolName === TOOL_FS_DELETE && call?.name === TOOL_FS_DELETE) {
      const deleted = call.args.path;
      if (typeof deleted === 'string' && deleted.startsWith('/')) events.push({ kind: 'deleted', path: normalizePath(deleted) });
      continue;
    }
    const detail = message.details as { writtenPath?: unknown } | undefined;
    const first = message.content[0];
    const directory = message.toolName === TOOL_FS_MKDIR && first?.type === 'text'
      ? /^Created directory (\/[^\r\n]+)$/.exec(first.text)?.[1] : undefined;
    const written = readFileOutput(message, sessionId) ?? writtenFile(message, call)?.path ?? directory
      ?? (message.toolName === TOOL_FS_CREATE_FILE && typeof detail?.writtenPath === 'string' ? detail.writtenPath : undefined);
    if (written?.startsWith('/')) events.push({ kind: 'written', path: normalizePath(written), anchor: call?.entryId ?? entryIds[index] });
  }
  const anchors = new Set<string>();
  for (const event of events.reverse()) {
    if (event.kind === 'renamed') {
      if (within(path, event.to) && followMoves) {
        path = event.from + path.slice(event.to.length);
      } else if (within(path, event.from) || within(path, event.to)) {
        return { anchors: [...anchors], attached: false, replaced: true };
      }
    } else if (event.kind === 'deleted') {
      if (within(path, event.path)) return { anchors: [...anchors], attached: false, replaced: true };
    } else if (event.kind === 'written') {
      if (path === event.path) anchors.add(event.anchor);
    } else if (within(path, event.path)) {
      return { anchors: [...anchors], attached: true, replaced: false };
    }
  }
  return { anchors: [...anchors], attached: false, replaced: false };
}

async function libraryFileOrigin(session: NonNullable<Awaited<ReturnType<typeof getSession>>>, path: string) {
  const tree = await new DexieSessionRepo(sessionTreeDb).open(session);
  const active = findFileOrigin(await tree.findEntriesOnBranch({ order: 'oldestFirst' }), session.id, path, true);
  return active.anchors.length || active.attached || active.replaced ? active
    : findFileOrigin(await tree.findEntries({ order: 'oldestFirst' }), session.id, path, false);
}

type FileDestination =
  | { kind: 'directory'; path: string }
  | { kind: 'chat'; sessionId: string; anchors: string[] };

async function locateLibraryFile(path: string): Promise<Extract<FileDestination, { kind: 'directory' }> | undefined> {
  try {
    await vfs.identifyDirectory(path.slice(0, path.lastIndexOf('/')) || '/');
    const info = await vfs.lstat(path);
    if (info.isFile() || info.isDirectory()) return { kind: 'directory', path };
  } catch {
    return undefined;
  }
}

async function resolveLibraryFileSource(path: string, sessionId?: string, localUpload = false): Promise<FileDestination | undefined> {
  if (localUpload || !sessionId) {
    const directory = await locateLibraryFile(path);
    if (directory || !sessionId) return directory;
  }
  const session = await getSession(sessionId).catch(() => undefined);
  if (session) {
    const origin = localUpload || session.treeMigrationFailed ? undefined : await libraryFileOrigin(session, path).catch(() => undefined);
    if (origin?.attached && !origin.anchors.length) {
      const directory = await locateLibraryFile(path);
      if (directory) return directory;
    }
    return { kind: 'chat', sessionId, anchors: origin?.anchors ?? [] };
  }
  if (!localUpload) return locateLibraryFile(path);
}

export { locateLibraryFile, resolveLibraryFileSource };
