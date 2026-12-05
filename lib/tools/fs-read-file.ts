import { Type } from 'typebox';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { TOOL_FS_READ_FILE } from '@/lib/tools/names';
import { normalizePath, vfs } from '@/lib/persistence/vfs';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { isFolderRelativePath } from '@/lib/agent/folder-attachment';
import { isOfficeDocument } from '@/lib/content/office-formats';
import { readDocumentRange } from '@/lib/content/office-read-range';
import { ensureOffscreen } from './offscreen';
import { checkVfsPath } from './tool-approval';
import { MAX_READ_SIZE, isBinaryContent, formatSize } from './fs-helpers';

const FsReadFileParameters = Type.Object({
  path: Type.String({
    description: 'Absolute path of the file to read.',
  }),
  start_line: Type.Optional(Type.Number({
    description: 'Start line number (1-based, inclusive). Omit to read from the beginning.',
  })),
  end_line: Type.Optional(Type.Number({
    description: 'End line number (1-based, inclusive). Omit to read to the end.',
  })),
  section: Type.Optional(Type.String({ description: 'Exact heading or sheet name in an attached office file. Line ranges are relative to the selected section.' })),
  cells: Type.Optional(Type.String({ description: 'Optional worksheet cell range, e.g. B2:D10. Use with section set to the worksheet name.' })),
  start_column: Type.Optional(Type.Number({ description: 'Column offset for continuing a clipped long line.' })),
});

export function createFsReadFileTool(sessionId?: string): AgentTool<typeof FsReadFileParameters> {
  return {
  name: TOOL_FS_READ_FILE,
  label: 'Read File',
  description:
    'Read the contents of a file from the virtual filesystem. ' +
    'Reads uploaded Office documents in this conversation, including files inside folders and archives. Use section for an exact sheet name or heading. ' +
    'Supports optional line range (1-based) to read a specific section. ' +
    'Large files (>100 KB) are automatically truncated — use start_line/end_line to read specific sections.',
  parameters: FsReadFileParameters,

  async execute(_toolCallId, params, signal): Promise<AgentToolResult<{}>> {
    signal?.throwIfAborted();
    if (params.path.startsWith('uploads/') && !isFolderRelativePath(params.path)) {
      throw new Error('Invalid attachment path.');
    }
    const uploadRoot = sessionId && `${workspaceRootForSession(sessionId)}/uploads/`;
    const path = normalizePath(uploadRoot && params.path.startsWith('uploads/')
      ? `${workspaceRootForSession(sessionId)}/${params.path}` : params.path);
    const attachmentPath = /^\/workspaces\/[^/]+\/uploads\/[^/]+\/.+/u.test(path);
    const officeText = attachmentPath && /\/(?:parsed|office-extract-[\w-]+)\.md$/u.test(path);
    const officeOriginal = attachmentPath && isOfficeDocument(path);
    if ((officeText || officeOriginal) && (!uploadRoot || !path.startsWith(uploadRoot))) {
      throw new Error('Select an office attachment from the current conversation.');
    }
    const isOfficeAttachment = officeText || officeOriginal;
    const exists = isOfficeAttachment ? (await checkVfsPath(path))?.isFile() : await vfs.exists(path);
    if (!exists) {
      throw new Error(`File not found: ${params.path}`);
    }
    if (officeOriginal) {
      await ensureOffscreen();
      signal?.throwIfAborted();
      const { path: _path, ...range } = params;
      const id = crypto.randomUUID();
      const cancel = () => { void chrome.runtime.sendMessage({ type: 'office-cancel', id }).catch(() => {}); };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        const response = await chrome.runtime.sendMessage({ type: 'office-read', id, path, range, maxChars: MAX_READ_SIZE }) as { result?: string; error?: string } | undefined;
        signal?.throwIfAborted();
        if (response?.result === undefined) throw new Error(response?.error ?? 'Office parser unavailable.');
        return { content: [{ type: 'text', text: response.result }], details: {} };
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    }

    const rawData = await vfs.readFile(path);
    const data = rawData instanceof Uint8Array ? rawData : new TextEncoder().encode(rawData as string);

    if (isBinaryContent(data)) {
      const stat = await vfs.stat(params.path);
      return {
        content: [{ type: 'text', text: `Binary file: ${params.path} (${formatSize(stat.size)})` }],
        details: {},
      };
    }

    const content = new TextDecoder().decode(data);
    if (params.section || params.cells || params.start_column || officeText) {
      if (!uploadRoot || !path.startsWith(uploadRoot)) throw new Error('Select an office attachment from the current conversation.');
      return { content: [{ type: 'text', text: readDocumentRange(content, params, MAX_READ_SIZE) }], details: {} };
    }
    const lines = content.split('\n');
    const totalLines = lines.length;

    const startLine = Math.max(1, params.start_line ?? 1);
    const endLine = Math.min(totalLines, params.end_line ?? totalLines);

    if (startLine > totalLines) {
      throw new Error(`start_line ${startLine} exceeds total lines (${totalLines})`);
    }

    const slice = lines.slice(startLine - 1, endLine);
    let text = slice.join('\n');

    if (text.length > MAX_READ_SIZE) {
      text = text.slice(0, MAX_READ_SIZE) +
        `\n\n--- Truncated (>${formatSize(MAX_READ_SIZE)}). Use start_line/end_line to read specific sections. ---`;
    }

    const rangeInfo = (params.start_line || params.end_line)
      ? `[Lines ${startLine}-${Math.min(endLine, totalLines)} of ${totalLines}]\n`
      : `[${totalLines} lines]\n`;

    return {
      content: [{ type: 'text', text: rangeInfo + text }],
      details: {},
    };
  },
  };
}

export const fsReadFileTool = createFsReadFileTool();
