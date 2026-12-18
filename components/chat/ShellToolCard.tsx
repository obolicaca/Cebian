import { useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  Check,
  ChevronRight,
  Copy,
  FileText,
  Folder,
  Loader2,
  ScrollText,
  Terminal,
  Undo2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { browser } from 'wxt/browser';
import { Button } from '@/components/ui/button';
import { downloadFile } from '@/lib/browser/downloads';
import { t } from '@/lib/i18n';
import { vfs } from '@/lib/persistence/vfs';
import {
  WORKSPACES_ROOT,
  escapesRootViaDotDot,
  hasForbiddenPathSegment,
  isWorkspacePathForSession,
  normalizePath,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import { buildVfsTerminalUrl } from '@/lib/shell/terminal-protocol';
import type {
  RunShellDetails,
  ShellFileChange,
  ShellFileChangeKind,
  ShellUndoResult,
} from '@/lib/shell/types';
import { fileOutputHash } from '@/lib/tools/file-output';
import { copyText } from '@/lib/ui/clipboard';
import { assertNever, isValidSessionId, oneLine } from '@/lib/utils';

type ShellToolStatus = 'running' | 'done' | 'error' | 'cancelled';
type ShellUndoUiState = 'idle' | 'pending' | 'conflict' | 'undone' | 'expired';

const MAX_VISIBLE_CHANGED_FILES = 8;

interface ShellToolCardProps {
  status: ShellToolStatus;
  args: Record<string, unknown>;
  details?: RunShellDetails;
  result?: string;
  outputFilePath?: string;
  spillPath?: string;
  sessionId?: string | null;
  archivedFilePaths?: Readonly<Record<string, string>>;
  onUndo?: (checkpointId: string, force?: boolean) => Promise<ShellUndoResult>;
  defaultOpen?: boolean;
}

function isShellFileChangeKind(value: unknown): value is ShellFileChangeKind {
  return value === 'created' || value === 'modified' || value === 'deleted';
}

function parseChangedFiles(raw: unknown): ShellFileChange[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed: ShellFileChange[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { path, kind } = item as Record<string, unknown>;
    if (
      typeof path === 'string'
      && path.length > 1
      && path.startsWith('/')
      && !path.includes('\0')
      && path.isWellFormed()
      && isShellFileChangeKind(kind)
    ) {
      parsed.push({ path, kind });
    }
  }
  return parsed.length > 0 ? parsed : undefined;
}

/**
 * 运行时收窄工具结果的 `details` 为 `RunShellDetails`。
 * 抵御历史消息、报错空对象 `{}` 或损坏的 IndexedDB 行，避免卡片渲染崩溃。
 */
function parseRunShellDetails(details: unknown): RunShellDetails | undefined {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const {
    command,
    cwd,
    exitCode,
    stdout,
    stderr,
    durationMs,
    truncated,
    spillPath,
    outputFilePath,
    changedFiles: rawChangedFiles,
    undoCheckpointId: rawUndoCheckpointId,
  } = details as Record<string, unknown>;
  if (
    typeof command !== 'string'
    || typeof cwd !== 'string'
    || typeof exitCode !== 'number'
    || !Number.isInteger(exitCode)
    || typeof stdout !== 'string'
    || typeof stderr !== 'string'
    || typeof durationMs !== 'number'
    || !Number.isFinite(durationMs)
    || durationMs < 0
    || typeof truncated !== 'boolean'
  ) {
    return undefined;
  }
  if (spillPath !== undefined && typeof spillPath !== 'string') return undefined;
  if (outputFilePath !== undefined && typeof outputFilePath !== 'string') return undefined;

  const changedFiles = parseChangedFiles(rawChangedFiles);
  const undoCheckpointId =
    typeof rawUndoCheckpointId === 'string' && rawUndoCheckpointId.trim().length > 0
      ? rawUndoCheckpointId
      : undefined;

  return {
    command,
    cwd,
    exitCode,
    stdout,
    stderr,
    durationMs,
    truncated,
    ...(spillPath !== undefined ? { spillPath } : {}),
    ...(outputFilePath !== undefined ? { outputFilePath } : {}),
    ...(changedFiles !== undefined ? { changedFiles } : {}),
    ...(undoCheckpointId !== undefined ? { undoCheckpointId } : {}),
  };
}

/** 格式化单次命令耗时：1 秒内显示毫秒（如 `24ms`），1–10 秒保留一位小数（如 `1.2s`），10 秒以上取整秒。 */
function formatShellDuration(durationMs: number | undefined): string | undefined {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return undefined;
  }
  const roundedMs = Math.round(durationMs);
  if (roundedMs < 1000) return `${roundedMs}ms`;
  if (roundedMs < 10_000) {
    const seconds = (roundedMs / 1000).toFixed(1).replace(/\.0$/, '');
    return `${seconds}s`;
  }
  return `${Math.round(roundedMs / 1000)}s`;
}

/**
 * 将命令的工作目录归一化为相对会话工作区的紧凑路径；
 * 若本身就是工作区根目录则返回 `undefined`，折叠重复路径噪声。
 */
function formatRelativeShellCwd(
  cwd: string | undefined,
  sessionId?: string | null,
): string | undefined {
  if (typeof cwd !== 'string') return undefined;
  const trimmed = cwd.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith('/')) {
    const normalized = normalizePath(trimmed);
    if (isValidSessionId(sessionId)) {
      const root = workspaceRootForSession(sessionId as string);
      if (normalized === root) return undefined;
      if (normalized.startsWith(root + '/')) {
        return normalized.slice(root.length + 1) || undefined;
      }
      // 会话 ID 已知但目录落在当前会话工作区之外（例如越界报错卡）：保留规范化绝对路径，
      // 绝不剥离其他会话的 UUID 前缀或把 `/` 隐去。
      return normalized;
    }
    const workspacesPrefix = `${WORKSPACES_ROOT}/`;
    if (normalized.startsWith(workspacesPrefix)) {
      const rest = normalized.slice(workspacesPrefix.length);
      const slashIndex = rest.indexOf('/');
      const candidateSessionId = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
      if (isValidSessionId(candidateSessionId)) {
        return slashIndex === -1 ? undefined : (rest.slice(slashIndex + 1) || undefined);
      }
    }
    return normalized;
  }

  const cleaned = trimmed
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
  if (!cleaned || cleaned === '.') return undefined;
  return cleaned;
}

function serializeArgsFallback(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return '';
  }
}

function formatChangedFileLabel(absPath: string, sessionId?: string | null): string {
  return formatRelativeShellCwd(absPath, sessionId) ?? (absPath.split('/').pop() || absPath);
}

/**
 * 为变更文件徽章生成安全的 VFS 预览链接：
 * - 已删除（或撤销后被移除的新建）文件不生成死链；
 * - 收藏快照视图仅链接到 `archivedFilePaths` 明确映射的归档副本；
 * - 实时视图严格校验路径留在当前会话工作区内。
 */
function resolveChangedFileHref(
  change: ShellFileChange,
  sessionId: string | null | undefined,
  archivedFilePaths: Readonly<Record<string, string>> | undefined,
  isUndone: boolean,
): string | undefined {
  const existsNow = isUndone ? change.kind !== 'created' : change.kind !== 'deleted';
  if (!existsNow) return undefined;

  if (archivedFilePaths) {
    const archived = archivedFilePaths[change.path];
    if (typeof archived !== 'string' || !archived.startsWith('/') || hasForbiddenPathSegment(archived)) {
      return undefined;
    }
    return browser.runtime.getURL('/vfs.html') + fileOutputHash(normalizePath(archived));
  }

  if (!isValidSessionId(sessionId)) return undefined;
  const validSessionId = sessionId as string;
  const workspaceRoot = workspaceRootForSession(validSessionId);
  if (
    hasForbiddenPathSegment(change.path)
    || escapesRootViaDotDot(change.path, workspaceRoot, 0)
    || !isWorkspacePathForSession(change.path, validSessionId)
  ) {
    return undefined;
  }
  return browser.runtime.getURL('/vfs.html') + fileOutputHash(normalizePath(change.path));
}

function changeSymbol(kind: ShellFileChangeKind): string {
  switch (kind) {
    case 'created':
      return '+';
    case 'modified':
      return '~';
    case 'deleted':
      return '-';
    default:
      return assertNever(kind);
  }
}

/** 终端区块内的轻量化一键复制按钮：调用统一的 `copyText` 并在图标上短暂切换对勾确认。 */
function InlineCopyButton({
  text,
  label,
  testId,
}: {
  text: string;
  label: string;
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy() {
    // 使用 silent 模式与 CopyButton 保持一致：按钮自身已切换为对勾与「已复制」，避免叠加成功 toast；
    // 失败时仍显式弹错提示，避免静默失败。
    const ok = await copyText(text, { silent: true });
    if (!mountedRef.current) return;
    if (!ok) {
      toast.error(t('common.copyFailed'));
      return;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    setCopied(true);
    timerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopied(false);
      timerRef.current = null;
    }, 1500);
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      className="h-5 px-1.5 text-[0.68rem] text-muted-foreground hover:text-foreground"
      aria-label={copied ? t('common.copied') : label}
      title={copied ? t('common.copied') : label}
      data-testid={testId}
      onClick={() => void handleCopy()}
    >
      {copied
        ? <Check className="size-3 text-success" aria-hidden="true" />
        : <Copy className="size-3" aria-hidden="true" />}
      <span>{copied ? t('common.copied') : t('common.copy')}</span>
    </Button>
  );
}

/**
 * `run_shell` 专属终端工具卡片：
 * - 折叠态展示执行状态图标、终端图标、`$ <单行命令>`、非 0 退出码徽章与耗时；
 * - 下方挂载产物文件与超长输出溢写日志的 VFS 预览链接与下载按钮；
 * - 展开态分区展示命令（含非根 `cwd` 与一键复制）、`stdout`（含截断提示与复制）以及独立高亮的 `stderr`。
 */
function ShellToolCard({
  status,
  args,
  details,
  result,
  outputFilePath,
  spillPath,
  sessionId,
  archivedFilePaths,
  onUndo,
  defaultOpen = false,
}: ShellToolCardProps) {
  const bodyId = useId();
  const artifactLinkId = useId();
  const spillLinkId = useId();
  const [open, setOpen] = useState(defaultOpen);
  const [downloadingPaths, setDownloadingPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [undoState, setUndoState] = useState<ShellUndoUiState>('idle');
  const [conflictPaths, setConflictPaths] = useState<string[]>([]);
  const [showAllChanges, setShowAllChanges] = useState(false);
  const inFlightDownloadsRef = useRef<Set<string>>(new Set());
  const inFlightUndoRef = useRef(false);
  const undoEpochRef = useRef(0);
  const mountedRef = useRef(true);

  const undoCheckpointId = details?.undoCheckpointId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    undoEpochRef.current += 1;
    inFlightUndoRef.current = false;
    setUndoState('idle');
    setConflictPaths([]);
    setShowAllChanges(false);
  }, [undoCheckpointId, sessionId]);

  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const rawCommand = details?.command ?? (typeof safeArgs.command === 'string' ? safeArgs.command : '');
  const commandSummary = oneLine(rawCommand);
  const hasCommand = commandSummary.length > 0;
  const rawCwd = details?.cwd ?? (typeof safeArgs.cwd === 'string' ? safeArgs.cwd : undefined);
  const relativeCwd = formatRelativeShellCwd(rawCwd, sessionId);
  const hasNonZeroExit = status !== 'running' && details !== undefined && details.exitCode !== 0;
  const durationLabel = formatShellDuration(details?.durationMs);

  const outputFilename = outputFilePath?.split('/').pop();
  const distinctSpillPath = spillPath && spillPath !== outputFilePath ? spillPath : undefined;
  const spillFilename = distinctSpillPath?.split('/').pop();
  const hasSpillRow = Boolean(distinctSpillPath && spillFilename);

  const changedFiles = status !== 'running' ? (details?.changedFiles ?? []) : [];
  let createdCount = 0;
  let modifiedCount = 0;
  let deletedCount = 0;
  for (const change of changedFiles) {
    if (change.kind === 'created') createdCount += 1;
    else if (change.kind === 'modified') modifiedCount += 1;
    else if (change.kind === 'deleted') deletedCount += 1;
  }
  const canShowUndo = status !== 'running' && !archivedFilePaths && Boolean(undoCheckpointId && onUndo);
  const hasChangesRow = changedFiles.length > 0 || canShowUndo;
  const visibleChangedFiles = showAllChanges
    ? changedFiles
    : changedFiles.slice(0, MAX_VISIBLE_CHANGED_FILES);
  const hiddenChangedCount = Math.max(0, changedFiles.length - visibleChangedFiles.length);

  async function handleUndo(force: boolean) {
    if (!undoCheckpointId || !onUndo || inFlightUndoRef.current) return;
    const epoch = undoEpochRef.current;
    inFlightUndoRef.current = true;
    setUndoState('pending');
    try {
      const outcome = await onUndo(undoCheckpointId, force);
      if (!mountedRef.current || undoEpochRef.current !== epoch) return;
      if (outcome.ok) {
        setConflictPaths([]);
        setUndoState('undone');
        toast.success(t('chat.shell.undoSuccess'));
        return;
      }
      switch (outcome.reason) {
        case 'conflict':
          setConflictPaths(outcome.conflicts);
          setUndoState('conflict');
          return;
        case 'already_undone':
          setConflictPaths([]);
          setUndoState('undone');
          toast.info(t('chat.shell.alreadyUndone'));
          return;
        case 'not_found':
          setConflictPaths([]);
          setUndoState('expired');
          toast.info(t('chat.shell.undoExpired'));
          return;
        case 'busy':
          setUndoState(force ? 'conflict' : 'idle');
          toast.warning(t('chat.shell.undoBusy'));
          return;
        case 'cancelled':
          setUndoState(force ? 'conflict' : 'idle');
          return;
        case 'error':
          setUndoState(force ? 'conflict' : 'idle');
          toast.error(t('chat.shell.undoFailed'));
          return;
        default:
          return assertNever(outcome);
      }
    } catch {
      if (mountedRef.current && undoEpochRef.current === epoch) {
        setUndoState(force ? 'conflict' : 'idle');
        toast.error(t('chat.shell.undoFailed'));
      }
    } finally {
      if (undoEpochRef.current === epoch) {
        inFlightUndoRef.current = false;
      }
    }
  }

  async function downloadOutput(path: string, name: string) {
    if (inFlightDownloadsRef.current.has(path)) return;
    inFlightDownloadsRef.current.add(path);
    setDownloadingPaths((prev) => {
      const next = new Set(prev);
      next.add(path);
      return next;
    });
    try {
      if (!(await vfs.stat(path)).isFile()) throw new Error('Expected a regular file');
      const data = await vfs.readFile(path);
      if (!(data instanceof Uint8Array)) throw new Error('Expected file bytes');
      await downloadFile(
        name,
        new Blob([data as BlobPart], { type: 'application/octet-stream' }),
        'application/octet-stream',
      );
    } catch {
      if (mountedRef.current) toast.error(t('common.downloadFailed'));
    } finally {
      inFlightDownloadsRef.current.delete(path);
      if (mountedRef.current) {
        setDownloadingPaths((prev) => {
          if (!prev.has(path)) return prev;
          const next = new Set(prev);
          next.delete(path);
          return next;
        });
      }
    }
  }

  const commandBody = hasCommand ? rawCommand : serializeArgsFallback(safeArgs);
  const terminalHref = !archivedFilePaths && hasCommand && isValidSessionId(sessionId)
    ? buildVfsTerminalUrl(workspaceRootForSession(sessionId as string), {
        baseUrl: browser.runtime.getURL('/vfs.html'),
        command: rawCommand,
        cwd: rawCwd,
      })
    : undefined;
  const showFallbackResult = (!details && Boolean(result))
    || (status === 'error' && Boolean(result) && result!.trim() !== (details?.stderr ?? '').trim());

  return (
    <div
      data-testid="shell-tool-card"
      data-status={status}
      data-exit-code={details !== undefined ? String(details.exitCode) : undefined}
      className="border border-border rounded-lg overflow-hidden text-[0.8rem] min-w-0"
    >
      {/* Collapsed header: status icon, terminal icon, command summary, exit badge, duration, chevron */}
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        data-testid="shell-card-toggle"
        className="w-full flex items-center gap-2 px-3.5 py-2.5 bg-card hover:bg-accent/50 transition-colors text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => setOpen((prev) => !prev)}
      >
        {status === 'running' && (
          <Loader2 className="size-4 text-primary animate-spin shrink-0" aria-hidden="true" />
        )}
        {status === 'done' && (
          <Check className="size-4 text-success shrink-0" aria-hidden="true" />
        )}
        {status === 'error' && (
          <X className="size-4 text-destructive shrink-0" aria-hidden="true" />
        )}
        {status === 'cancelled' && (
          <Ban className="size-4 text-muted-foreground shrink-0" aria-hidden="true" />
        )}

        <Terminal className="size-3.5 text-muted-foreground shrink-0" aria-hidden="true" />

        {commandSummary ? (
          <span
            dir="ltr"
            title={commandSummary}
            className="min-w-0 flex-1 flex items-center gap-1.5 font-mono text-xs text-foreground/90"
          >
            <span className="text-muted-foreground/70 select-none shrink-0" aria-hidden="true">$</span>
            <span className="truncate" data-testid="shell-card-command">
              {commandSummary}
            </span>
          </span>
        ) : (
          <span className="flex-1 text-muted-foreground truncate" data-testid="shell-card-command">
            {t('tools.runShell')}
          </span>
        )}

        {hasNonZeroExit && (
          <span
            dir="ltr"
            data-testid="shell-card-exit-code"
            className="shrink-0 rounded border border-warning/35 bg-warning/10 px-1.5 py-0.5 font-mono text-[0.68rem] font-medium tabular-nums text-warning"
          >
            {t('chat.shell.exitCode', [String(details.exitCode)])}
          </span>
        )}

        {durationLabel && (
          <span
            dir="ltr"
            data-testid="shell-card-duration"
            className="shrink-0 font-mono text-[0.68rem] tabular-nums text-muted-foreground/80"
          >
            {durationLabel}
          </span>
        )}

        <ChevronRight
          className={`size-3.5 text-muted-foreground/50 shrink-0 transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
          aria-hidden="true"
        />
      </button>

      {/* User artifact row: VFS preview link + Download button */}
      {outputFilePath && outputFilename && (
        <div
          data-testid="shell-card-artifact"
          className="flex items-center gap-2 border-t border-border px-3.5 py-1.5 bg-card/40"
        >
          <FileText className="size-3.5 text-muted-foreground shrink-0" aria-hidden="true" />
          <a
            id={artifactLinkId}
            dir="ltr"
            className="min-w-0 flex-1 truncate text-info underline"
            href={browser.runtime.getURL('/vfs.html') + fileOutputHash(outputFilePath)}
            target="_blank"
            rel="noopener noreferrer"
            title={outputFilename}
          >
            {outputFilename}
          </a>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-describedby={artifactLinkId}
            data-testid="shell-card-artifact-download"
            disabled={downloadingPaths.has(outputFilePath)}
            onClick={() => void downloadOutput(outputFilePath, outputFilename)}
          >
            {t('common.download')}
          </Button>
        </div>
      )}

      {/* Oversized spill log row: separate full output log link + Download button */}
      {hasSpillRow && distinctSpillPath && spillFilename && (
        <div
          data-testid="shell-card-spill"
          className="flex items-center gap-2 border-t border-border px-3.5 py-1.5 bg-card/40"
        >
          <ScrollText className="size-3.5 text-muted-foreground shrink-0" aria-hidden="true" />
          <span className="shrink-0 text-xs text-muted-foreground">
            {t('chat.shell.fullOutputLog')}
          </span>
          <a
            id={spillLinkId}
            dir="ltr"
            className="min-w-0 flex-1 truncate font-mono text-xs text-info underline"
            href={browser.runtime.getURL('/vfs.html') + fileOutputHash(distinctSpillPath)}
            target="_blank"
            rel="noopener noreferrer"
            title={spillFilename}
          >
            {spillFilename}
          </a>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-describedby={spillLinkId}
            data-testid="shell-card-spill-download"
            disabled={downloadingPaths.has(distinctSpillPath)}
            onClick={() => void downloadOutput(distinctSpillPath, spillFilename)}
          >
            {t('common.download')}
          </Button>
        </div>
      )}

      {/* Workspace changed-files summary badges, file links & one-click CoW undo */}
      {hasChangesRow && (
        <div
          data-testid="shell-card-changes"
          className="border-t border-border px-3.5 py-2 bg-card/40 space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" data-testid="shell-card-change-badges">
              {createdCount > 0 && (
                <span
                  data-testid="shell-card-changes-created"
                  className="inline-flex items-center rounded border border-success/30 bg-success/10 px-1.5 py-0.5 font-mono text-[0.68rem] font-medium tabular-nums text-success"
                >
                  {t('chat.shell.changedCreated', [String(createdCount)])}
                </span>
              )}
              {modifiedCount > 0 && (
                <span
                  data-testid="shell-card-changes-modified"
                  className="inline-flex items-center rounded border border-warning/35 bg-warning/10 px-1.5 py-0.5 font-mono text-[0.68rem] font-medium tabular-nums text-warning"
                >
                  {t('chat.shell.changedModified', [String(modifiedCount)])}
                </span>
              )}
              {deletedCount > 0 && (
                <span
                  data-testid="shell-card-changes-deleted"
                  className="inline-flex items-center rounded border border-destructive/30 bg-destructive/10 px-1.5 py-0.5 font-mono text-[0.68rem] font-medium tabular-nums text-destructive"
                >
                  {t('chat.shell.changedDeleted', [String(deletedCount)])}
                </span>
              )}
            </div>

            {canShowUndo && (
              <div className="flex items-center gap-1.5 shrink-0">
                {undoState === 'undone' ? (
                  <span
                    data-testid="shell-card-undone"
                    className="inline-flex items-center gap-1 rounded border border-border/60 bg-muted/60 px-1.5 py-0.5 text-[0.68rem] text-muted-foreground"
                  >
                    <Check className="size-3 text-success" aria-hidden="true" />
                    <span>{t('chat.shell.undone')}</span>
                  </span>
                ) : undoState === 'expired' ? (
                  <span
                    data-testid="shell-card-undo-expired"
                    className="text-[0.68rem] text-muted-foreground/80"
                  >
                    {t('chat.shell.undoExpired')}
                  </span>
                ) : (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="shell-card-undo"
                    className="h-6 px-2 text-[0.7rem] text-muted-foreground hover:text-foreground"
                    disabled={undoState === 'pending' || undoState === 'conflict'}
                    onClick={() => void handleUndo(false)}
                  >
                    {undoState === 'pending'
                      ? <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                      : <Undo2 className="size-3" aria-hidden="true" />}
                    <span>{undoState === 'pending' ? t('chat.shell.undoing') : t('chat.shell.undo')}</span>
                  </Button>
                )}
              </div>
            )}
          </div>

          {visibleChangedFiles.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="shell-card-changed-files">
              {visibleChangedFiles.map((change) => {
                const label = formatChangedFileLabel(change.path, sessionId);
                const href = resolveChangedFileHref(
                  change,
                  sessionId,
                  archivedFilePaths,
                  undoState === 'undone',
                );
                const symbol = changeSymbol(change.kind);
                const toneClass = change.kind === 'created'
                  ? 'text-success'
                  : change.kind === 'modified'
                    ? 'text-warning'
                    : 'text-destructive';

                if (href) {
                  return (
                    <a
                      key={`${change.kind}:${change.path}`}
                      dir="ltr"
                      data-testid="shell-card-changed-file-link"
                      data-change-kind={change.kind}
                      className="inline-flex max-w-full items-center gap-1 rounded border border-border/60 bg-muted/35 px-1.5 py-0.5 font-mono text-[0.68rem] text-info hover:underline"
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={label}
                    >
                      <span className={`shrink-0 ${toneClass}`} aria-hidden="true">{symbol}</span>
                      <span className="truncate">{label}</span>
                    </a>
                  );
                }

                return (
                  <span
                    key={`${change.kind}:${change.path}`}
                    dir="ltr"
                    data-testid="shell-card-changed-file-label"
                    data-change-kind={change.kind}
                    title={label}
                    className="inline-flex max-w-full items-center gap-1 rounded border border-border/50 bg-muted/25 px-1.5 py-0.5 font-mono text-[0.68rem] text-muted-foreground"
                  >
                    <span className={`shrink-0 ${toneClass}`} aria-hidden="true">{symbol}</span>
                    <span className={`truncate ${change.kind === 'deleted' && undoState !== 'undone' ? 'line-through' : ''}`}>
                      {label}
                    </span>
                  </span>
                );
              })}

              {hiddenChangedCount > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="shell-card-changes-more"
                  className="h-5 px-1.5 text-[0.68rem] text-muted-foreground hover:text-foreground"
                  onClick={() => setShowAllChanges(true)}
                >
                  {t('chat.shell.moreFiles', [String(hiddenChangedCount)])}
                </Button>
              )}

              {showAllChanges && changedFiles.length > MAX_VISIBLE_CHANGED_FILES && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="shell-card-changes-less"
                  className="h-5 px-1.5 text-[0.68rem] text-muted-foreground hover:text-foreground"
                  onClick={() => setShowAllChanges(false)}
                >
                  {t('chat.shell.showLessFiles')}
                </Button>
              )}
            </div>
          )}

          {undoState === 'conflict' && (
            <div
              data-testid="shell-card-undo-conflict"
              className="rounded-md border border-warning/35 bg-warning/10 px-2.5 py-2 space-y-2"
            >
              <div className="flex items-start gap-1.5 text-xs text-warning">
                <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{t('chat.shell.undoConflictTitle')}</span>
              </div>
              {conflictPaths.length > 0 && (
                <ul
                  dir="ltr"
                  data-testid="shell-card-undo-conflict-files"
                  className="space-y-0.5 pl-5 list-disc font-mono text-[0.68rem] text-foreground/85"
                >
                  {conflictPaths.map((path) => (
                    <li key={path} className="break-all">
                      {formatChangedFileLabel(path, sessionId)}
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="destructive"
                  size="xs"
                  data-testid="shell-card-undo-force"
                  onClick={() => void handleUndo(true)}
                >
                  {t('chat.shell.undoOverwrite')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="shell-card-undo-cancel"
                  onClick={() => {
                    setConflictPaths([]);
                    setUndoState('idle');
                  }}
                >
                  {t('common.cancel')}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Expandable body: command, stdout, stderr, and fallback error/result */}
      {open && (
        <div id={bodyId} className="border-t border-border overflow-hidden divide-y divide-border/50">
          {/* Command block */}
          {commandBody && (
            <div className="px-3.5 py-2.5 bg-card/60 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="text-[0.65rem] font-medium text-muted-foreground/70">
                    {hasCommand ? t('chat.shell.command') : t('chat.tool.args')}
                  </span>
                  {relativeCwd && (
                    <span
                      dir="ltr"
                      data-testid="shell-card-cwd"
                      title={rawCwd}
                      className="inline-flex max-w-[14rem] items-center gap-1 rounded border border-border/60 bg-muted/60 px-1.5 py-px font-mono text-[0.65rem] text-muted-foreground"
                    >
                      <Folder className="size-2.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">{relativeCwd}</span>
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {terminalHref && (
                    <a
                      href={terminalHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="shell-card-open-terminal"
                      title={t('chat.shell.openInTerminal')}
                      className="inline-flex h-5 items-center gap-1 rounded px-1.5 text-[0.68rem] text-muted-foreground hover:bg-accent hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Terminal className="size-3 shrink-0" aria-hidden="true" />
                      <span>{t('chat.shell.openInTerminal')}</span>
                    </a>
                  )}
                  <InlineCopyButton
                    text={commandBody}
                    label={hasCommand ? t('chat.shell.copyCommand') : t('common.copy')}
                    testId="shell-card-copy-command"
                  />
                </div>
              </div>
              <pre
                dir="ltr"
                className="max-h-40 overflow-y-auto rounded-md border border-border/60 bg-muted/40 px-2.5 py-2 font-mono text-xs text-foreground/90 whitespace-pre-wrap break-all"
              >
                <code>{commandBody}</code>
              </pre>
            </div>
          )}

          {/* Structured stdout / stderr */}
          {details && (
            <>
              {details.stdout.length > 0 && (
                <div className="px-3.5 py-2.5 bg-card/60 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[0.65rem] font-medium text-muted-foreground/70 font-mono">
                      {t('chat.shell.stdout')}
                    </span>
                    <InlineCopyButton
                      text={details.stdout}
                      label={t('chat.shell.copyOutput')}
                      testId="shell-card-copy-stdout"
                    />
                  </div>
                  <pre
                    dir="ltr"
                    data-testid="shell-card-stdout"
                    className="max-h-56 overflow-y-auto rounded-md border border-border/60 bg-muted/30 px-2.5 py-2 font-mono text-xs text-foreground/90 whitespace-pre-wrap break-all"
                  >
                    <code>{details.stdout}</code>
                  </pre>
                </div>
              )}

              {details.stderr.length > 0 && (
                <div className="px-3.5 py-2.5 bg-card/60 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[0.65rem] font-medium text-destructive font-mono">
                      {t('chat.shell.stderr')}
                    </span>
                    <InlineCopyButton
                      text={details.stderr}
                      label={t('chat.shell.copyStderr')}
                      testId="shell-card-copy-stderr"
                    />
                  </div>
                  <pre
                    dir="ltr"
                    data-testid="shell-card-stderr"
                    className="max-h-56 overflow-y-auto rounded-md border border-destructive/25 bg-destructive/8 px-2.5 py-2 font-mono text-xs text-destructive whitespace-pre-wrap break-all"
                  >
                    <code>{details.stderr}</code>
                  </pre>
                </div>
              )}

              {details.stdout.length === 0 && details.stderr.length === 0 && !showFallbackResult && (
                <div className="px-3.5 py-2 bg-card/60 text-xs text-muted-foreground/80">
                  {t('chat.shell.noOutput')}
                </div>
              )}

              {details.truncated && (
                <div
                  data-testid="shell-card-truncated"
                  className="px-3.5 py-2 bg-muted/30 text-[0.72rem] text-muted-foreground"
                >
                  {hasSpillRow ? t('chat.shell.truncatedWithSpill') : t('chat.shell.truncated')}
                </div>
              )}
            </>
          )}

          {/* Fallback when structured details are absent (historical or thrown tool error) */}
          {showFallbackResult && result && (
            <div className="px-3.5 py-2.5 bg-card/60 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span
                  className={`text-[0.65rem] font-medium ${status === 'error' ? 'text-destructive' : 'text-muted-foreground/70'}`}
                >
                  {status === 'error' ? t('chat.shell.error') : t('chat.tool.result')}
                </span>
                <InlineCopyButton
                  text={result}
                  label={t('common.copy')}
                  testId="shell-card-copy-result"
                />
              </div>
              <pre
                dir="ltr"
                data-testid="shell-card-result"
                className={`max-h-56 overflow-y-auto rounded-md border px-2.5 py-2 font-mono text-xs whitespace-pre-wrap break-all ${
                  status === 'error'
                    ? 'border-destructive/25 bg-destructive/8 text-destructive'
                    : 'border-border/60 bg-muted/30 text-muted-foreground'
                }`}
              >
                <code>{result}</code>
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── 公开 API ───

export {
  ShellToolCard,
  formatRelativeShellCwd,
  formatShellDuration,
  parseRunShellDetails,
};
