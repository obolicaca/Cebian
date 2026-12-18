import { isFolderRelativePath } from '@/lib/agent/folder-attachment';
import {
  escapesRootViaDotDot,
  hasForbiddenPathSegment,
  isContextArchivePath,
  isShellOutputsPath,
  normalizePath,
  shellOutputsDirForSession,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import { isValidSessionId } from '@/lib/utils';
import { TOOL_FS_CREATE_FILE, TOOL_FS_CREATE_OFFICE, TOOL_RUN_SHELL } from './names';

const TEXT_EXTENSIONS = 'md|markdown|html|htm|txt';
const DATA_EXTENSIONS = 'csv|tsv|json|xml|svg';
const OFFICE_EXTENSIONS = 'docx|xlsx|pptx';
const OUTPUT_EXTENSIONS = `${TEXT_EXTENSIONS}|${DATA_EXTENSIONS}|${OFFICE_EXTENSIONS}`;
/** `run_shell` 支持预览/下载的用户产物扩展名清单（单一事实源，供 `emit` 报错提示与扩展名校验共用）。 */
const SHELL_ARTIFACT_EXTENSIONS: readonly string[] = Object.freeze(OUTPUT_EXTENSIONS.split('|'));
const outputExtension = new RegExp(`\\.(${OUTPUT_EXTENSIONS})$`, 'i');
const officeExtension = new RegExp(`\\.(?:${OFFICE_EXTENSIONS})$`, 'i');
const textExtension = new RegExp(`\\.(?:${TEXT_EXTENSIONS})$`, 'i');
const extensionsInLabel = new RegExp(`\\.(?:${OUTPUT_EXTENSIONS})(?![\\p{L}\\p{M}\\p{N}._-])`, 'giu');

/** 判断路径是否属于 `run_shell` 支持预览/下载的用户产物扩展名（与 `runner.ts` 单一事实源共用）。 */
function isShellArtifactPath(path: string): boolean {
  return outputExtension.test(path);
}

function fileOutputHash(path: string): string {
  return '#' + path.split('/').map(segment => encodeURIComponent(segment)
    .replace(/[()]/g, character => character === '(' ? '%28' : '%29')).join('/');
}

function readFileOutput(
  result: { toolName: string; content: readonly { type: string; text?: string }[]; isError: boolean; details?: unknown },
  sessionId: string,
): string | undefined {
  if (result.isError) return;
  const detail = result.details;

  if (result.toolName === TOOL_RUN_SHELL) {
    if (!isValidSessionId(sessionId)) return;
    const rawPath = detail && typeof detail === 'object' && 'outputFilePath' in detail
      ? (detail as { outputFilePath?: unknown }).outputFilePath
      : undefined;
    if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || !rawPath.isWellFormed() || rawPath.includes('\0')) return;
    if (hasForbiddenPathSegment(rawPath)) return;
    const workspaceRoot = workspaceRootForSession(sessionId);
    if (escapesRootViaDotDot(rawPath, workspaceRoot, 0)) return;
    const path = normalizePath(rawPath);
    const root = workspaceRoot + '/';
    if (!path.startsWith(root)) return;
    const rel = path.slice(root.length);
    if (!isFolderRelativePath(rel)) return;
    // 排除 `.shell-outputs/`、`.context-archive/` 与其他隐藏点号路径，防止内部日志进入资料库溯源或收藏归档
    if (isShellOutputsPath(path) || isContextArchivePath(path)) return;
    if (rel.split('/').some(segment => segment.startsWith('.'))) return;
    if (!isShellArtifactPath(path)) return;
    return path;
  }

  const office = result.toolName === TOOL_FS_CREATE_OFFICE;
  if (!office && result.toolName !== TOOL_FS_CREATE_FILE) return;
  const first = result.content[0];
  const rawPath = detail && typeof detail === 'object' && 'writtenPath' in detail
    ? detail.writtenPath
    : first?.type === 'text'
      ? (office
        ? /^Created (\/[^\r\n]+)\. Link to the file with \[(?:DOCX|XLSX|PPTX)\]\(#\/[^\r\n]+\)\.$/
        : /^Created (\/[^\r\n]+) \(\d+ bytes\)$/).exec(first.text ?? '')?.[1]
      : undefined;
  if (typeof rawPath !== 'string' || !rawPath.isWellFormed()) return;
  const path = normalizePath(rawPath);
  const root = workspaceRootForSession(sessionId) + '/';
  if (path.startsWith(root) && (office ? officeExtension : textExtension).test(path)
    && isFolderRelativePath(path.slice(root.length))) return path;
}

/**
 * 读取 `run_shell` 超长输出自动溢写的 `.shell-outputs/<callId>.log` 路径。
 * 刻意独立于 {@link readFileOutput}，避免内部溢写日志混入资料库溯源与消息收藏快照。
 */
function readShellSpillOutput(
  result: { toolName: string; isError: boolean; details?: unknown },
  sessionId: string,
): string | undefined {
  if (result.isError || result.toolName !== TOOL_RUN_SHELL || !isValidSessionId(sessionId)) return;
  const detail = result.details;
  const rawPath = detail && typeof detail === 'object' && 'spillPath' in detail
    ? (detail as { spillPath?: unknown }).spillPath
    : undefined;
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || !rawPath.isWellFormed() || rawPath.includes('\0')) return;
  if (hasForbiddenPathSegment(rawPath)) return;
  const spillDir = shellOutputsDirForSession(sessionId);
  if (escapesRootViaDotDot(rawPath, spillDir, 0)) return;
  const path = normalizePath(rawPath);
  const prefix = spillDir + '/';
  if (!path.startsWith(prefix)) return;
  const rel = path.slice(prefix.length);
  if (!rel || rel.includes('/') || rel.startsWith('.') || !isFolderRelativePath(rel) || !/\.log$/i.test(rel)) return;
  if (hasForbiddenPathSegment(rel.slice(0, -4))) return;
  return path;
}

function labelNamesFile(label: string, filename: string): boolean {
  const name = filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}._-])${name}(?=$|[^\\p{L}\\p{M}\\p{N}._-])`, 'u').test(label);
}

function findFileLinkCorrection(url: string, label: string, paths: readonly string[]):
  { requested: string; saved: string } | undefined {
  const hash = url.startsWith('#/')
    ? url
    : /^chrome-extension:\/\/[^/]+\/vfs\.html(?:\?[^#]*)?(#\/.*)$/i.exec(url)?.[1];
  if (!hash) return;

  let requested: string;
  try {
    requested = decodeURIComponent(hash.slice(1));
  } catch {
    return;
  }
  if (paths.includes(requested)) return;
  const directory = requested.slice(0, requested.lastIndexOf('/') + 1);
  const requestedName = requested.slice(directory.length);
  const extension = outputExtension.exec(requested)?.[1].toLowerCase();
  if (!extension) return;
  if (label.match(extensionsInLabel)?.length !== 1) return;
  const matches = paths.filter(path => {
    const split = path.lastIndexOf('/') + 1;
    if (path.slice(0, split) !== directory || !path.toLowerCase().endsWith('.' + extension)) return false;
    return labelNamesFile(label, path.slice(split));
  });
  if (matches.length !== 1) return;
  const saved = matches[0];
  if (requestedName.length >= saved.slice(directory.length).length && labelNamesFile(label, requestedName)) return;
  return { requested, saved };
}

export {
  SHELL_ARTIFACT_EXTENSIONS,
  fileOutputHash,
  findFileLinkCorrection,
  isShellArtifactPath,
  readFileOutput,
  readShellSpillOutput,
};
