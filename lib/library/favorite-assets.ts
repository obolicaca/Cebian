import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { extractFolderAttachments, extractUserAttachments } from '@/lib/agent/message-helpers';
import { isSafeRelPath, vfs } from '@/lib/persistence/vfs';
import { CEBIAN_HOME, UPLOADS_ROOT, workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { findFileLinkCorrection, readFileOutput } from '@/lib/tools/file-output';
import { TOOL_FS_CREATE_FILE } from '@/lib/tools/names';

const archiveRoot = `${CEBIAN_HOME}/library/snapshots`;
type AssetKind = 'file' | 'directory';
type Assets = Record<string, AssetKind>;

function archivePath(archiveId: string, source?: string): string {
  return `${archiveRoot}/${archiveId}${source ?? ''}`;
}

/** 快照只收录当前对话工作区及显式链接到的上传文件。 */
function isSnapshotSource(path: string, sessionId: string): boolean {
  return path.startsWith('/') && isSafeRelPath(path.slice(1)) &&
    (path.startsWith(workspaceRootForSession(sessionId) + '/') || path.startsWith(UPLOADS_ROOT + '/'));
}

async function archiveAssets(messages: AgentMessage[], sessionId: string, archiveId: string): Promise<Assets> {
  const assets: Assets = Object.create(null);
  const workspace = workspaceRootForSession(sessionId);
  const references = new Set<string>();
  const toolPaths: string[] = [];
  const checkedDirectories = new Set<string>();

  async function checkParents(path: string): Promise<void> {
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (!parent || checkedDirectories.has(parent)) return;
    await checkParents(parent);
    if (!(await vfs.lstat(parent)).isDirectory()) throw new Error(`Invalid snapshot directory: ${parent}`);
    checkedDirectories.add(parent);
  }

  async function copy(source: string): Promise<void> {
    if (Object.hasOwn(assets, source)) return;
    if (!isSnapshotSource(source, sessionId)) throw new Error(`Invalid snapshot path: ${source}`);
    await checkParents(source);
    const node = await vfs.lstat(source);
    const destination = archivePath(archiveId, source);
    if (node.isDirectory()) {
      await vfs.mkdir(destination, { recursive: true });
      assets[source] = 'directory';
      checkedDirectories.add(source);
      for (const name of await vfs.readdir(source)) await copy(`${source}/${name}`);
    } else if (node.isFile()) {
      const bytes = (await vfs.readFile(source)) as unknown as Uint8Array;
      await vfs.writeFile(destination, bytes);
      assets[source] = 'file';
    } else {
      throw new Error(`Snapshot path is neither a file nor a directory: ${source}`);
    }
  }

  for (const message of messages) {
    if (message.role === 'toolResult') {
      const detail = message.details as { writtenPath?: unknown } | undefined;
      const path = readFileOutput(message, sessionId) ??
        (!message.isError && message.toolName === TOOL_FS_CREATE_FILE &&
          typeof detail?.writtenPath === 'string' && isSnapshotSource(detail.writtenPath, sessionId)
          ? detail.writtenPath : undefined);
      if (path) {
        toolPaths.push(path);
        references.add(path);
      }
    } else if (message.role === 'user') {
      for (const folder of extractFolderAttachments(message)) references.add(`${workspace}/${folder.workspacePath}`);
      for (const recording of extractUserAttachments(message).recordings) {
        if (recording.harPath) references.add(`${workspace}/${recording.harPath}`);
      }
    }
  }

  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const block of message.content) {
      if (block.type !== 'text') continue;
      for (const match of block.text.matchAll(/\[([^\]\n]*)\]\(<?((?:chrome-extension:\/\/[^/]+\/vfs\.html(?:\?[^#\s]*)?)?#\/[^)>\n]+)>?(?:\s+"[^"\n]*")?\)/gi)) {
        const [, label, href] = match;
        let path: string;
        try {
          path = decodeURIComponent(href.slice(href.indexOf('#') + 1));
        } catch {
          continue;
        }
        if (isSnapshotSource(path, sessionId)) {
          const corrected = !await vfs.exists(path) && findFileLinkCorrection(href, label, toolPaths);
          references.add(corrected ? corrected.saved : path);
        }
      }
    }
  }

  for (const path of references) await copy(path);
  if (references.size > 0) await vfs.flush();
  return assets;
}

async function removeArchive(archiveId: string): Promise<void> {
  try {
    await vfs.rm(archivePath(archiveId), { recursive: true, force: true });
  } catch (error) {
    console.warn('[library] could not remove snapshot archive', error);
  }
}

export type { Assets };
export { archiveAssets, archivePath, isSnapshotSource, removeArchive };
