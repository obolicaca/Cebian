// 上下文无损归档：把被微压缩折叠的大工具输出与被摘要替代的历史全文
// 写入 `/workspaces/{sessionId}/.context-archive/`，供大模型在需要精确原句、
// 表格或报错细节时通过现有 `fs_read_file` / `fs_search` 工具按需回查。

import { vfs } from '@/lib/persistence/vfs';
import { contextArchiveDirForSession } from '@/lib/persistence/vfs-paths';
import { isValidSessionId } from '@/lib/utils';

interface ArchiveToolOutputInput {
  /** 在当前会话消息序列中的序号，用于稳定命名。 */
  index: number;
  toolName: string;
  target?: string;
  text: string;
  isError?: boolean;
}

interface ArchiveHistoryInput {
  /** 归档序号（同会话内递增）。 */
  seq: number;
  text: string;
  /** 已有归档路径清单：命中同内容哈希的历史归档时直接复用，避免重压写出重复文件。 */
  existingPaths?: readonly string[];
}

/** 把工具名清洗成安全的文件名片段，防止路径穿越或非法字符。 */
function sanitizeArchiveSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);
  return cleaned || 'tool';
}

/** 对字符串做轻量稳定哈希（FNV-1a 32-bit，混入总长度与头/中/尾采样，避免同页眉页脚碰撞）。 */
function shortHash(text: string): string {
  let h = 0x811c9dc5 ^ text.length;
  h = Math.imul(h, 0x01000193);
  const sample =
    text.length <= 4096
      ? text
      : text.slice(0, 1536) +
        text.slice(Math.floor(text.length / 2) - 512, Math.floor(text.length / 2) + 512) +
        text.slice(-1536);
  for (let i = 0; i < sample.length; i++) {
    h ^= sample.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36).padStart(7, '0').slice(0, 7);
}

/**
 * 把单条大工具输出原件写入会话隐藏归档目录。
 *
 * 失败或 sessionId 非法时记录警告并返回 `null`——归档是增益能力，绝不因写盘失败阻断压缩。
 */
async function archiveToolOutput(
  sessionId: string,
  input: ArchiveToolOutputInput,
): Promise<string | null> {
  if (!isValidSessionId(sessionId) || !input.text) return null;
  const dir = contextArchiveDirForSession(sessionId);
  const idx = String(Math.max(0, input.index)).padStart(3, '0');
  const tool = sanitizeArchiveSegment(input.toolName);
  const hash = shortHash(input.text);
  const path = `${dir}/tool-${idx}-${tool}-${hash}.txt`;
  const headerLines = [
    '# Archived Tool Output',
    `- tool: ${input.toolName}`,
    ...(input.target ? [`- target: ${input.target}`] : []),
    `- status: ${input.isError ? 'error' : 'ok'}`,
    `- chars: ${input.text.length}`,
    '',
    '---',
    '',
  ];
  try {
    await vfs.writeFile(path, `${headerLines.join('\n')}${input.text}`);
    return path;
  } catch (err) {
    console.warn('[context-archive] failed to archive tool output:', path, err);
    return null;
  }
}

/** 把被摘要覆盖的完整对话转录归档到会话工作区，便于后续按需回查。 */
async function archiveCompactedHistory(
  sessionId: string,
  input: ArchiveHistoryInput,
): Promise<string | null> {
  if (!isValidSessionId(sessionId) || !input.text.trim()) return null;
  const dir = contextArchiveDirForSession(sessionId);
  const hash = shortHash(input.text);
  const reusable = input.existingPaths?.find(
    (p) => p.startsWith(`${dir}/history-`) && p.endsWith(`-${hash}.md`),
  );
  if (reusable) return reusable;
  const seq = String(Math.max(1, input.seq)).padStart(3, '0');
  const path = `${dir}/history-${seq}-${hash}.md`;
  try {
    await vfs.writeFile(path, input.text);
    return path;
  } catch (err) {
    console.warn('[context-archive] failed to archive compacted history:', path, err);
    return null;
  }
}

/** 清空会话隐藏归档目录（`/clear` 触发；目录不存在时静默忽略）。 */
async function clearContextArchive(sessionId: string): Promise<void> {
  if (!isValidSessionId(sessionId)) return;
  const dir = contextArchiveDirForSession(sessionId);
  try {
    if (await vfs.exists(dir)) {
      await vfs.rm(dir, { recursive: true, force: true });
    }
  } catch (err) {
    console.warn('[context-archive] failed to clear archive dir:', dir, err);
  }
}

// ─── Public API ───

export {
  archiveCompactedHistory,
  archiveToolOutput,
  clearContextArchive,
};
