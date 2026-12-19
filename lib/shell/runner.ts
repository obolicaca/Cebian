// 浏览器内虚拟 Shell 会话级执行器：编排 `just-bash/browser` 与 `ShellVfsAdapter`，
// 提供每命令隔离适配器、会话级内存 `/tmp`、硬执行上限、超时与 `AbortSignal` 取消、
// 安全违例无条件升级、超长输出自动溢写 `.shell-outputs/` 与用户产物识别。

import { InMemoryFs, type CustomCommand } from 'just-bash/browser';
import { isFolderRelativePath } from '@/lib/agent/folder-attachment';
import { vfs } from '@/lib/persistence/vfs';
import {
  hasForbiddenPathSegment,
  normalizePath,
  resolveSessionWorkspacePath,
  shellOutputsDirForSession,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import { isValidSessionId } from '@/lib/utils';
import { isShellArtifactPath } from '@/lib/tools/file-output';
import { createCebianCustomCommands } from './custom-commands';
import { createShellEngine, type ShellExecutionLimits } from './engine';
import { createDefaultShellDocumentExtractor } from './extractors';
import {
  analyzeShellStateChanges,
  computeRelativeCwd,
  reconcilePersistedEnv,
  sanitizePersistedEnv,
  validateRealWorkspaceDir,
} from './session-state';
import type {
  RunShellDetails,
  ShellAccessMode,
  ShellBeforeWorkspaceWriteHook,
  ShellDocumentExtractor,
  ShellFileChange,
  ShellFsScope,
  ShellSecurityViolation,
  ShellSessionState,
  ShellUndoOptions,
  ShellUndoResult,
} from './types';
import {
  DEFAULT_MAX_UNDO_BYTES,
  DEFAULT_MAX_UNDO_CHECKPOINTS,
  createShellUndoStore,
} from './undo-store';
import { DEFAULT_TMP_MAX_BYTES, ShellVfsAdapter, createShellTmpFs } from './vfs-adapter';

interface SessionShellRunnerOptions {
  /** 会话级纯内存 `/tmp` 保留字节总上限，默认 16 MiB。 */
  tmpMaxBytes?: number;
  /** 单会话最多保留的 CoW 撤销检查点数，默认 10。 */
  undoMaxCheckpoints?: number;
  /** 单会话 CoW 撤销快照总字节上限，默认 10 MiB。 */
  undoMaxBytes?: number;
  /** 可选只读文档提取边界（默认使用生产实现，测试可注入轻量替身）。 */
  documentExtractor?: ShellDocumentExtractor;
  /** 初始 / 重置后的默认工作目录（默认会话工作区根）；独立终端传入 `/`，避免凭空创建不存在的会话工作区。 */
  defaultCwd?: string;
}

/** 执行器允许调用方收紧的执行上限子集（均受硬上限钳制，不可放宽）。 */
type ShellRunnerExecutionLimits = Partial<
  Pick<
    ShellExecutionLimits,
    | 'maxExecutionTimeMs'
    | 'maxLoopIterations'
    | 'maxCommandCount'
    | 'maxCallDepth'
    | 'maxOutputSize'
    | 'maxAwkIterations'
    | 'maxSedIterations'
    | 'maxJqIterations'
  >
>;

interface ShellRunRequest {
  /** 待执行的 Shell 命令文本（非空，UTF-8 上限 16 KiB）。 */
  command: string;
  /** 运行期文件系统模式：只读放行或严格只读模式必须锁定为 `'readonly'`。 */
  mode: ShellAccessMode;
  /**
   * 文件系统作用域（默认 `workspace`）。`global` 允许读写整个 VFS（系统初始目录本身不可删除 / 改名），
   * `HOME` 指向 `/home/user`，`cwd` 可为任意 VFS 目录；工作区外变更不进入会话撤销检查点。
   */
  scope?: ShellFsScope;
  /** 是否为本次命令开启网络访问（`curl` / `wget`），默认关闭。 */
  network?: boolean;
  /** 可选执行子目录（相对会话工作区或工作区内绝对路径，默认工作区根）。 */
  cwd?: string;
  /** 是否在显式传入 `cwd` 且命令未执行 `cd` 离开时，将该真实工作区目录同步持久化为后续默认 `cwd`（默认 `false`，供交互式 VFS 终端开启）。 */
  persistExplicitCwd?: boolean;
  /** 工具调用 ID，用于生成 `.shell-outputs/<sanitizedCallId>.log` 溢写文件名。 */
  callId?: string;
  /** 单次超时上限（毫秒），默认 15,000 ms，硬上限 30,000 ms。 */
  timeoutMs?: number;
  /** 外部取消信号（用户停止生成或会话中止）。 */
  signal?: AbortSignal;
  /** 可选自定义内置命令（如扩展文档解析或产物导出命令）。 */
  customCommands?: CustomCommand[];
  /** 可选持久化工作区写前钩子（供写前快照或撤销检查点注入）。 */
  onBeforeWorkspaceWrite?: ShellBeforeWorkspaceWriteHook;
  /** 是否将本次 `readwrite` 变更写入会话 CoW 撤销检查点存储（默认 `true`；无撤销入口的 VFS 终端可置为 `false`，仍返回 `changedFiles` 且不淘汰聊天撤销历史）。 */
  recordUndoCheckpoint?: boolean;
  /** 可选收紧的执行上限覆写（不可放宽超过硬上限）。 */
  executionLimits?: ShellRunnerExecutionLimits;
}

interface ShellRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
  spillPath?: string;
  outputFilePath?: string;
  changedFiles?: ShellFileChange[];
  undoCheckpointId?: string;
  details: RunShellDetails;
}

interface SessionShellRunner {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  exec(request: ShellRunRequest): Promise<ShellRunResult>;
  /** 获取当前会话持久化的工作目录与已导出变量名快照（同步无 IO）。 */
  getState(): ShellSessionState;
  /** 校验并返回当前有效的持久化工作目录（若原目录已被删除/替换，则静默回退至工作区根）。`workspace` 作用域下工作区外的持久化目录返回工作区根。 */
  resolveCurrentCwd(scope?: ShellFsScope): Promise<string>;
  /** 撤销指定写时复制检查点，把工作区恢复到该命令执行前状态。 */
  undoCheckpoint(checkpointId: string, options?: ShellUndoOptions): Promise<ShellUndoResult>;
  /** 重置会话持久化 `cwd`、导出环境变量、内存 `/tmp` 与撤销检查点，保留持久化工作区文件。 */
  reset(): void;
  /** 销毁执行器、取消进行中的命令并释放内存 `/tmp` 与撤销快照。 */
  dispose(): void;
}

const DEFAULT_SHELL_TIMEOUT_MS = 15_000;
const MAX_SHELL_TIMEOUT_MS = 30_000;
const MAX_SHELL_COMMAND_BYTES = 16 * 1024;
const MAX_SINGLE_STREAM_BYTES = 16 * 1024;
const MAX_COMBINED_OUTPUT_BYTES = 24 * 1024;

const DEFAULT_MAX_LOOP_ITERATIONS = 10_000;
const DEFAULT_MAX_COMMAND_COUNT = 10_000;
const DEFAULT_MAX_CALL_DEPTH = 64;
const DEFAULT_MAX_OUTPUT_SIZE = 4 * 1024 * 1024;
const DEFAULT_MAX_SUB_ITERATIONS = 10_000;

const EXECUTION_LIMIT_MESSAGE_BODY =
  'increase executionLimits\\.|limit exceeded|exceeded maximum|too many (?:iterations|commands|open|files|levels|substitutions|arguments|\\*\\* segments)|exceeds [^\\n]*limit|maximum [^\\n]*depth|invalid bounded allocation|grew while being read|cyclic value cannot be converted|output accounting';

/**
 * 匹配 `just-bash` 触发 `ExecutionLimitError` 时落入 `exitCode === 126` 的特征错误文案
 * （锚定 `bash:` / `sed:` / `awk:` / `jq:` 行首前缀，避免误伤普通 stderr 文本与手动 `exit 126`）。
 * 注：上游 `just-bash@3.6.4` 在循环触达 `maxLoopIterations` 前若已有 stderr 输出，会省略循环限额横幅。
 */
const EXECUTION_LIMIT_STDERR_RE = new RegExp(
  `(?:^|\\n)(?:bash|sed|awk|jq):\\s+[^\\n]*(?:${EXECUTION_LIMIT_MESSAGE_BODY})`,
  'i',
);

/**
 * 匹配 `sed` / `awk` / `jq` 自捕获 `ExecutionLimitError` 后写入 stderr 的限额错误行：
 * 即使被外层 `|| true` 掩盖为退出码 0，仍需强制按执行超限抛错。
 */
const SUBCOMMAND_EXECUTION_LIMIT_STDERR_RE = new RegExp(
  `(?:^|\\n)(?:sed|awk|jq):\\s+[^\\n]*(?:${EXECUTION_LIMIT_MESSAGE_BODY})`,
  'i',
);

/** 匹配 `just-bash` 触发内部执行截止时间时落入 `exitCode === 124` 的特征错误文案（锚定 `bash:` 行首前缀）。 */
const EXECUTION_DEADLINE_STDERR_RE =
  /(?:^|\n)bash:\s+[^\n]*exceeded (?:its )?execution deadline/i;

const textEncoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function codePointUtf8Bytes(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

/** 按 UTF-8 字节预算截取头部前缀，永不撕裂 UTF-16 代理对，优先在末尾 25% 区间对齐换行符。 */
function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const cp = text.codePointAt(end)!;
    const step = cp > 0xffff ? 2 : 1;
    const cpBytes = codePointUtf8Bytes(cp);
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    end += step;
  }
  const raw = text.slice(0, end);
  if (end < text.length) {
    const lastNewline = raw.lastIndexOf('\n');
    if (lastNewline >= Math.floor(raw.length * 0.75)) {
      return raw.slice(0, lastNewline + 1);
    }
  }
  return raw;
}

/** 按 UTF-8 字节预算截取尾部后缀，永不撕裂 UTF-16 代理对，优先在开头 25% 区间对齐换行符。 */
function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  let bytes = 0;
  let start = text.length;
  while (start > 0) {
    let charStart = start - 1;
    const low = text.charCodeAt(charStart);
    if (low >= 0xdc00 && low <= 0xdfff && charStart > 0) {
      const high = text.charCodeAt(charStart - 1);
      if (high >= 0xd800 && high <= 0xdbff) {
        charStart -= 1;
      }
    }
    const cp = text.codePointAt(charStart)!;
    const cpBytes = codePointUtf8Bytes(cp);
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    start = charStart;
  }
  const raw = text.slice(start);
  if (start > 0) {
    const firstNewline = raw.indexOf('\n');
    if (firstNewline !== -1 && firstNewline <= Math.floor(raw.length * 0.25)) {
      return raw.slice(firstNewline + 1);
    }
  }
  return raw;
}

function summarizeStream(
  raw: string,
  totalBytes: number,
  budgetBytes: number,
  spillPath: string,
): string {
  if (totalBytes <= budgetBytes) return raw;

  const makeBanner = (omitted: number): string =>
    `\n... [truncated ${omitted} bytes (${totalBytes} bytes total); full output saved to ${spillPath}] ...\n`;

  const worstBannerBytes = utf8ByteLength(makeBanner(totalBytes));
  const contentBudget = budgetBytes - worstBannerBytes;
  if (contentBudget <= 0) {
    return sliceUtf8Prefix(makeBanner(totalBytes), budgetBytes);
  }

  const headBudget = Math.floor(contentBudget * 0.55);
  const tailBudget = contentBudget - headBudget;
  const head = sliceUtf8Prefix(raw, headBudget);
  const tail = sliceUtf8Suffix(raw, tailBudget);
  const keptBytes = utf8ByteLength(head) + utf8ByteLength(tail);
  const omittedBytes = Math.max(0, totalBytes - keptBytes);
  return `${head}${makeBanner(omittedBytes)}${tail}`;
}

function computeStreamBudgets(stdoutBytes: number, stderrBytes: number): {
  stdoutBudget: number;
  stderrBudget: number;
} {
  if (stderrBytes === 0) {
    return { stdoutBudget: MAX_SINGLE_STREAM_BYTES, stderrBudget: 0 };
  }
  if (stdoutBytes === 0) {
    return { stdoutBudget: 0, stderrBudget: MAX_SINGLE_STREAM_BYTES };
  }
  const halfCombined = Math.floor(MAX_COMBINED_OUTPUT_BYTES / 2);
  if (stdoutBytes <= stderrBytes) {
    const stdoutBudget = Math.min(stdoutBytes, halfCombined);
    const stderrBudget = Math.min(MAX_SINGLE_STREAM_BYTES, MAX_COMBINED_OUTPUT_BYTES - stdoutBudget);
    return { stdoutBudget, stderrBudget };
  }
  const stderrBudget = Math.min(stderrBytes, halfCombined);
  const stdoutBudget = Math.min(MAX_SINGLE_STREAM_BYTES, MAX_COMBINED_OUTPUT_BYTES - stderrBudget);
  return { stdoutBudget, stderrBudget };
}

function sanitizeCallId(callId?: string): string {
  if (typeof callId === 'string') {
    const trimmed = callId.trim();
    if (trimmed.length > 0 && !hasForbiddenPathSegment(trimmed)) {
      const cleaned = trimmed
        .replace(/[^A-Za-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 64);
      if (cleaned.length > 0 && !hasForbiddenPathSegment(cleaned)) {
        return cleaned;
      }
    }
  }
  return crypto.randomUUID();
}

function createAbortError(message = 'Shell execution aborted.'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function toAbortError(reason: unknown, fallback = 'Shell execution aborted.'): Error {
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason;
  }
  if (reason instanceof Error && reason.message) {
    return createAbortError(reason.message);
  }
  if (typeof reason === 'string' && reason.length > 0) {
    return createAbortError(reason);
  }
  return createAbortError(fallback);
}

function formatSecurityViolationError(violation: ShellSecurityViolation): Error {
  return new Error(
    `Shell security violation (${violation.code}): ${violation.message} [${violation.operation} ${violation.path}]`,
  );
}

function clampExecutionLimit(override: number | undefined, cap: number, name: string): number {
  if (override === undefined) return cap;
  if (!Number.isFinite(override) || override <= 0) {
    throw new RangeError(`${name} must be a positive finite number, got: ${override}`);
  }
  return Math.min(Math.max(1, Math.floor(override)), cap);
}

function resolveEffectiveTimeoutMs(timeoutMs?: number): number {
  return timeoutMs === undefined
    ? DEFAULT_SHELL_TIMEOUT_MS
    : clampExecutionLimit(timeoutMs, MAX_SHELL_TIMEOUT_MS, 'timeoutMs');
}

/** 全局作用域的显式 `cwd`：绝对 / `~` 路径指向任意 VFS 目录，相对路径基于会话工作区。 */
function resolveGlobalCwd(workspaceRoot: string, rawCwd: string): string {
  if (rawCwd.includes('\0') || hasForbiddenPathSegment(rawCwd)) {
    throw new Error(`Invalid working directory: ${rawCwd}`);
  }
  const abs = rawCwd.startsWith('/') || rawCwd === '~' || rawCwd.startsWith('~/');
  return normalizePath(abs ? rawCwd : `${workspaceRoot}/${rawCwd}`);
}

function buildSpillLogContent(rawStdout: string, rawStderr: string): string {
  if (rawStdout && !rawStderr) return rawStdout;
  if (!rawStdout && rawStderr) return rawStderr;
  const separator = rawStdout.endsWith('\n') ? '' : '\n';
  return `=== STDOUT ===\n${rawStdout}${separator}=== STDERR ===\n${rawStderr}`;
}

/**
 * 通过内部 `vfs.writeFile` 落盘完整溢写日志（绕过命令自身的 `readonly` 适配器，
 * 并在 `serializeMutation` 写锁回调内用 `lstat` 原子防御符号链接劫持 `.shell-outputs/`，消除 TOCTOU）。
 */
async function persistSpillLog(sessionId: string, callId: string | undefined, rawStdout: string, rawStderr: string): Promise<string> {
  const workspaceRoot = workspaceRootForSession(sessionId);
  const spillDir = shellOutputsDirForSession(sessionId);
  const spillPath = `${spillDir}/${sanitizeCallId(callId)}.log`;

  await vfs.writeFile(
    spillPath,
    buildSpillLogContent(rawStdout, rawStderr),
    undefined,
    async () => {
      for (const dir of [workspaceRoot, spillDir]) {
        try {
          const dirStat = await vfs.lstat(dir);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            throw new Error(`Cannot write shell spill log: ${dir} is not a real directory.`);
          }
        } catch (error) {
          if ((error as { code?: string })?.code !== 'ENOENT') throw error;
        }
      }

      try {
        const fileStat = await vfs.lstat(spillPath);
        if (fileStat.isSymbolicLink() || fileStat.isDirectory()) {
          throw new Error(`Cannot write shell spill log: ${spillPath} is not a regular file target.`);
        }
      } catch (error) {
        if ((error as { code?: string })?.code !== 'ENOENT') throw error;
      }
    },
  );
  return spillPath;
}

/**
 * 从本次执行中 `emit <file>` 记录的规范工作区路径中挑出最末一个仍然存在的真实普通文件。
 * 优先级高于自动推断的 `identifyOutputFilePath`，且同样适用于 `readonly` 模式。
 */
async function identifyEmittedFilePath(
  workspaceRoot: string,
  emittedWorkspacePaths: readonly string[],
): Promise<string | undefined> {
  const rootPrefix = `${workspaceRoot}/`;
  for (let i = emittedWorkspacePaths.length - 1; i >= 0; i--) {
    const candidate = emittedWorkspacePaths[i];
    if (typeof candidate !== 'string' || !candidate.isWellFormed()) continue;
    if (!candidate.startsWith(rootPrefix)) continue;
    const rel = candidate.slice(rootPrefix.length);
    if (!isFolderRelativePath(rel)) continue;
    if (rel.split('/').some((seg) => seg.startsWith('.'))) continue;
    if (!isShellArtifactPath(candidate)) continue;
    const parentSlash = candidate.lastIndexOf('/');
    const parent = parentSlash > 0 ? candidate.slice(0, parentSlash) : workspaceRoot;
    if (parent !== workspaceRoot) {
      const realParent = await validateRealWorkspaceDir(workspaceRoot, parent);
      if (realParent !== parent) continue;
    }
    try {
      const st = await vfs.lstat(candidate);
      if (st.isFile() && !st.isSymbolicLink()) {
        return candidate;
      }
    } catch {
      // 文件可能在后续步骤被删除，继续检查前一个 emit 候选路径
    }
  }
  return undefined;
}

/**
 * 从本次 `readwrite` 命令写入的工作区路径中挑出最末一个符合预览/下载预期的真实普通文件。
 * 自动排除 `.shell-outputs/`、`.context-archive/` 与其他点号隐藏路径，并用 `lstat` 确认非符号链接/目录。
 */
async function identifyOutputFilePath(
  workspaceRoot: string,
  writtenWorkspacePaths: readonly string[],
): Promise<string | undefined> {
  const rootPrefix = `${workspaceRoot}/`;
  for (let i = writtenWorkspacePaths.length - 1; i >= 0; i--) {
    const candidate = writtenWorkspacePaths[i];
    if (typeof candidate !== 'string' || !candidate.isWellFormed()) continue;
    if (!candidate.startsWith(rootPrefix)) continue;
    const rel = candidate.slice(rootPrefix.length);
    if (!isFolderRelativePath(rel)) continue;
    // 排除 `.shell-outputs/`、`.context-archive/` 与其他点号隐藏路径
    if (rel.split('/').some((seg) => seg.startsWith('.'))) continue;
    if (!isShellArtifactPath(candidate)) continue;
    try {
      const st = await vfs.lstat(candidate);
      if (st.isFile() && !st.isSymbolicLink()) {
        return candidate;
      }
    } catch {
      // 文件可能在后续步骤被删除，继续检查前一个候选路径
    }
  }
  return undefined;
}

/**
 * 创建会话级虚拟 Shell 执行器。
 *
 * 同一会话内共享有界内存 `/tmp`（默认 16 MiB），但每次命令执行都会新建独立 `ShellVfsAdapter`
 * 以严格隔离 `mode`、`securityViolation` 与 `writtenWorkspacePaths`。
 */
function createSessionShellRunner(
  sessionId: string,
  options: SessionShellRunnerOptions = {},
): SessionShellRunner {
  if (!isValidSessionId(sessionId)) {
    throw new Error(`Invalid sessionId for createSessionShellRunner: ${sessionId}`);
  }
  const tmpMaxBytes = options.tmpMaxBytes ?? DEFAULT_TMP_MAX_BYTES;
  const workspaceRoot = workspaceRootForSession(sessionId);
  const documentExtractor = options.documentExtractor ?? createDefaultShellDocumentExtractor();
  const undoStore = createShellUndoStore(sessionId, {
    maxCheckpoints: options.undoMaxCheckpoints ?? DEFAULT_MAX_UNDO_CHECKPOINTS,
    maxTotalBytes: options.undoMaxBytes ?? DEFAULT_MAX_UNDO_BYTES,
  });

  interface WriteLockWaiter {
    grant(): boolean;
    abortDispose(reason: Error): void;
  }

  let sessionTmpFs = createShellTmpFs(tmpMaxBytes);
  const defaultCwd = options.defaultCwd ?? workspaceRoot;
  let persistedCwd = defaultCwd;
  let persistedEnv: Record<string, string> = {};
  let generation = 0;
  let disposed = false;
  const inFlightControllers = new Set<AbortController>();
  let writeLockHeld = false;
  const writeLockQueue: WriteLockWaiter[] = [];

  function getState(): ShellSessionState {
    return {
      workspaceRoot,
      cwd: persistedCwd,
      relativeCwd: computeRelativeCwd(workspaceRoot, persistedCwd),
      envKeys: Object.keys(persistedEnv).sort(),
    };
  }

  async function resolveCurrentCwd(scope: ShellFsScope = 'workspace'): Promise<string> {
    if (disposed) {
      throw new Error('Shell runner has been disposed.');
    }
    const capturedGen = generation;
    const candidate = persistedCwd;
    if (candidate === workspaceRoot) {
      return workspaceRoot;
    }
    const insideWorkspace = candidate.startsWith(`${workspaceRoot}/`);
    // 人工终端（全局作用域）可能将 `cwd` 持久化到工作区外；工作区作用域的命令在工作区根执行，
    // 但不清除该持久化位置，保证终端下次仍从原目录继续。
    if (!insideWorkspace && scope === 'workspace') {
      return workspaceRoot;
    }
    const validated = await validateRealWorkspaceDir(insideWorkspace ? workspaceRoot : '/', candidate);
    if (!validated) {
      if (generation === capturedGen && !disposed && persistedCwd === candidate) {
        persistedCwd = defaultCwd;
      }
      return workspaceRoot;
    }
    return validated;
  }

  function handoffWriteLock(): void {
    while (writeLockQueue.length > 0) {
      const next = writeLockQueue.shift()!;
      if (next.grant()) {
        return;
      }
    }
    writeLockHeld = false;
  }

  function makeWriteLockRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      handoffWriteLock();
    };
  }

  /**
   * 申请每执行器 FIFO 异步写锁（串行化 `readwrite` 命令与 `undoCheckpoint`，保持 `readonly` 并发）：
   * 排队期间若外部 `signal` 中止或执行器 `dispose()`，立即出队拒绝并清理监听避免泄漏。
   */
  function acquireWriteLock(signal?: AbortSignal): Promise<() => void> {
    if (disposed) {
      return Promise.reject(createAbortError('Shell runner disposed.'));
    }
    if (signal?.aborted) {
      return Promise.reject(toAbortError(signal.reason));
    }
    if (!writeLockHeld) {
      writeLockHeld = true;
      return Promise.resolve(makeWriteLockRelease());
    }

    return new Promise<() => void>((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        const idx = writeLockQueue.indexOf(waiter);
        if (idx !== -1) {
          writeLockQueue.splice(idx, 1);
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(toAbortError(signal?.reason));
      };

      const waiter: WriteLockWaiter = {
        grant(): boolean {
          if (settled) return false;
          if (disposed) {
            settled = true;
            cleanup();
            reject(createAbortError('Shell runner disposed.'));
            return false;
          }
          if (signal?.aborted) {
            settled = true;
            cleanup();
            reject(toAbortError(signal.reason));
            return false;
          }
          settled = true;
          cleanup();
          resolve(makeWriteLockRelease());
          return true;
        },
        abortDispose(reason: Error): void {
          if (settled) return;
          settled = true;
          cleanup();
          reject(reason);
        },
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      writeLockQueue.push(waiter);
    });
  }

  async function exec(request: ShellRunRequest): Promise<ShellRunResult> {
    if (disposed) {
      throw new Error('Shell runner has been disposed.');
    }
    if (request.signal?.aborted) {
      throw toAbortError(request.signal.reason);
    }
    if (typeof request.command !== 'string' || request.command.trim().length === 0) {
      throw new Error('Shell command must be a non-empty string.');
    }
    if (request.command.includes('\0')) {
      throw new Error('Shell command contains invalid NUL byte.');
    }
    const commandBytes = utf8ByteLength(request.command);
    if (commandBytes > MAX_SHELL_COMMAND_BYTES) {
      throw new Error(
        `Shell command exceeds maximum length (${commandBytes} bytes > ${MAX_SHELL_COMMAND_BYTES} bytes).`,
      );
    }
    if (request.mode !== 'readonly' && request.mode !== 'readwrite') {
      throw new Error(`Invalid shell access mode: ${String(request.mode)}`);
    }

    const effectiveTimeoutMs = resolveEffectiveTimeoutMs(request.timeoutMs);
    const globalScope = request.scope === 'global';
    // 持久化 `cwd` 的合法范围：全局作用域可为任意真实 VFS 目录，否则限定当前会话工作区。
    const cwdRoot = globalScope ? '/' : workspaceRoot;
    const hasExplicitCwd = request.cwd !== undefined && request.cwd !== '';
    const explicitResolvedCwd = hasExplicitCwd
      ? (globalScope ? resolveGlobalCwd(workspaceRoot, request.cwd!) : resolveSessionWorkspacePath(sessionId, request.cwd!))
      : undefined;

    const executionLimits: ShellExecutionLimits = {
      maxExecutionTimeMs: clampExecutionLimit(
        request.executionLimits?.maxExecutionTimeMs,
        effectiveTimeoutMs,
        'maxExecutionTimeMs',
      ),
      maxLoopIterations: clampExecutionLimit(
        request.executionLimits?.maxLoopIterations,
        DEFAULT_MAX_LOOP_ITERATIONS,
        'maxLoopIterations',
      ),
      maxCommandCount: clampExecutionLimit(
        request.executionLimits?.maxCommandCount,
        DEFAULT_MAX_COMMAND_COUNT,
        'maxCommandCount',
      ),
      maxCallDepth: clampExecutionLimit(
        request.executionLimits?.maxCallDepth,
        DEFAULT_MAX_CALL_DEPTH,
        'maxCallDepth',
      ),
      maxOutputSize: clampExecutionLimit(
        request.executionLimits?.maxOutputSize,
        DEFAULT_MAX_OUTPUT_SIZE,
        'maxOutputSize',
      ),
      maxAwkIterations: clampExecutionLimit(
        request.executionLimits?.maxAwkIterations,
        DEFAULT_MAX_SUB_ITERATIONS,
        'maxAwkIterations',
      ),
      maxSedIterations: clampExecutionLimit(
        request.executionLimits?.maxSedIterations,
        DEFAULT_MAX_SUB_ITERATIONS,
        'maxSedIterations',
      ),
      maxJqIterations: clampExecutionLimit(
        request.executionLimits?.maxJqIterations,
        DEFAULT_MAX_SUB_ITERATIONS,
        'maxJqIterations',
      ),
    };

    const effectiveDeadlineMs = executionLimits.maxExecutionTimeMs!;
    const releaseLock = request.mode === 'readwrite'
      ? await acquireWriteLock(request.signal)
      : undefined;

    try {
      if (request.signal?.aborted) {
        throw toAbortError(request.signal.reason);
      }
      if (disposed) {
        throw createAbortError('Shell runner was disposed during execution.');
      }

      const runGeneration = generation;
      const resolvedCwd = explicitResolvedCwd ?? await resolveCurrentCwd(globalScope ? 'global' : 'workspace');
      if (request.signal?.aborted) {
        throw toAbortError(request.signal.reason);
      }
      if (disposed) {
        throw createAbortError('Shell runner was disposed during execution.');
      }

      const undoRecording = request.mode === 'readwrite' ? undoStore.beginRecording() : undefined;
      const isWorkspaceEvent = (event: Parameters<ShellBeforeWorkspaceWriteHook>[0]) =>
        (event.path === workspaceRoot || event.path.startsWith(`${workspaceRoot}/`))
        && (event.sourcePath === undefined
          || event.sourcePath === workspaceRoot
          || event.sourcePath.startsWith(`${workspaceRoot}/`));
      const composedBeforeWriteHook: ShellBeforeWorkspaceWriteHook | undefined =
        undoRecording || request.onBeforeWorkspaceWrite
          ? async (event) => {
              if (request.onBeforeWorkspaceWrite) {
                await request.onBeforeWorkspaceWrite(event);
              }
              if (undoRecording && (!globalScope || isWorkspaceEvent(event))) {
                await undoRecording.onBeforeWorkspaceWrite(event);
              }
            }
          : undefined;

      const adapter = new ShellVfsAdapter({
        sessionId,
        mode: request.mode,
        scope: globalScope ? 'global' : 'workspace',
        tmpMaxBytes,
        tmpFs: sessionTmpFs,
        onBeforeWorkspaceWrite: composedBeforeWriteHook,
      });

      const runController = new AbortController();
      inFlightControllers.add(runController);
      let timedOut = false;

      const onExternalAbort = () => {
        runController.abort(request.signal?.reason);
      };
      if (request.signal) {
        if (request.signal.aborted) {
          onExternalAbort();
        } else {
          request.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      // 超时计时器仅在取得写锁后启动，避免排队等待耗时误扣单次命令执行预算。
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        runController.abort(new Error(`Shell command timed out after ${effectiveDeadlineMs}ms.`));
      }, effectiveDeadlineMs);

      const startedAt = Date.now();
      let rawStdout = '';
      let rawStderr = '';
      let exitCode = 0;
      let writtenWorkspacePaths: string[] = [];
      const emittedWorkspacePaths: string[] = [];
      const startPersistedEnv = sanitizePersistedEnv(persistedEnv);
      let initialBashEnv: Record<string, string> = {};
      let postExecEnv: Record<string, string> = {};

      const throwIfInterruptedOrViolated = (): void => {
        // 无论退出码是否为 0（例如 `eval "echo x > a" || true` 或 `rm -f` 吞掉 EACCES），
        // 只要底层适配器记录了安全违例就必须无条件抛出 Error，确保 isError=true 传回模型。
        if (adapter.securityViolation) {
          throw formatSecurityViolationError(adapter.securityViolation);
        }
        if (request.signal?.aborted) {
          throw toAbortError(request.signal.reason);
        }
        if (disposed) {
          throw createAbortError('Shell runner was disposed during execution.');
        }
        if (timedOut) {
          throw new Error(`Shell command timed out after ${effectiveDeadlineMs}ms.`);
        }
      };

      try {
        // 当显式指定子目录 `cwd` 时，确认目标存在且为真实目录（同时防止符号链接越界）
        if (resolvedCwd !== workspaceRoot) {
          let cwdStat;
          try {
            cwdStat = await adapter.stat(resolvedCwd);
          } catch (error) {
            if (adapter.securityViolation) {
              throw formatSecurityViolationError(adapter.securityViolation);
            }
            if ((error as { code?: string })?.code === 'ENOENT') {
              throw new Error(`Working directory does not exist: ${resolvedCwd}`);
            }
            throw error;
          }
          if (!cwdStat.isDirectory) {
            throw new Error(`Working directory is not a directory: ${resolvedCwd}`);
          }
        }

        const cebianCommands = createCebianCustomCommands({
          adapter,
          documentExtractor,
          onEmit: (canonicalPath) => {
            emittedWorkspacePaths.push(canonicalPath);
          },
        });
        const customCommands = request.customCommands?.length
          ? [...cebianCommands, ...request.customCommands]
          : cebianCommands;

        // 固定核心环境变量覆写在持久化变量之上，确保任何历史 export 都无法劫持 HOME / PWD / TMPDIR。
        const execEnv: Record<string, string> = {
          ...startPersistedEnv,
          HOME: globalScope ? '/home/user' : workspaceRoot,
          PWD: resolvedCwd,
          TMPDIR: '/tmp',
        };

        // 不覆写 `sleep`，直接复用 `just-bash` 原生响应每命令 `e.signal` 的实现，
        // 避免内置 `timeout` 提前结束子信号时遗留未清理的定时器。
        const bash = createShellEngine({
          fs: adapter,
          cwd: resolvedCwd,
          env: execEnv,
          executionLimits,
          customCommands,
          network: request.network === true,
        });
        initialBashEnv = bash.getEnv();

        const execResult = await bash.exec(request.command, {
          cwd: resolvedCwd,
          signal: runController.signal,
        });

        throwIfInterruptedOrViolated();
        if (execResult.exitCode === 124 && EXECUTION_DEADLINE_STDERR_RE.test(execResult.stderr)) {
          throw new Error(`Shell command timed out after ${effectiveDeadlineMs}ms.`);
        }
        if (
          (execResult.exitCode === 126 && EXECUTION_LIMIT_STDERR_RE.test(execResult.stderr))
          || SUBCOMMAND_EXECUTION_LIMIT_STDERR_RE.test(execResult.stderr)
        ) {
          throw new Error(`Shell execution limit exceeded: ${execResult.stderr.trim()}`);
        }

        rawStdout = execResult.stdout;
        rawStderr = execResult.stderr;
        exitCode = execResult.exitCode;
        postExecEnv = execResult.env;
        if (request.mode === 'readwrite') {
          writtenWorkspacePaths = adapter.getWrittenWorkspacePaths();
        }
      } catch (error) {
        undoRecording?.discard();
        throwIfInterruptedOrViolated();
        throw error instanceof Error ? error : new Error(String(error));
      } finally {
        clearTimeout(timeoutTimer);
        request.signal?.removeEventListener('abort', onExternalAbort);
        if (!runController.signal.aborted) {
          runController.abort();
        }
        inFlightControllers.delete(runController);
        adapter.dispose();
      }

      const assertStillActive = (): void => {
        if (request.signal?.aborted) {
          throw toAbortError(request.signal.reason);
        }
        if (disposed) {
          throw createAbortError('Shell runner was disposed during execution.');
        }
      };

      const durationMs = Math.max(0, Date.now() - startedAt);
      const stdoutBytes = utf8ByteLength(rawStdout);
      const stderrBytes = utf8ByteLength(rawStderr);
      const needsSpill =
        stdoutBytes > MAX_SINGLE_STREAM_BYTES
        || stderrBytes > MAX_SINGLE_STREAM_BYTES
        || stdoutBytes + stderrBytes > MAX_COMBINED_OUTPUT_BYTES;

      let stdout = rawStdout;
      let stderr = rawStderr;
      let truncated = false;
      let spillPath: string | undefined;
      let outputFilePath: string | undefined;
      let changedFiles: ShellFileChange[] | undefined;
      let undoCheckpointId: string | undefined;

      try {
        assertStillActive();

        if (needsSpill) {
          truncated = true;
          spillPath = await persistSpillLog(sessionId, request.callId, rawStdout, rawStderr);
          assertStillActive();
          const { stdoutBudget, stderrBudget } = computeStreamBudgets(stdoutBytes, stderrBytes);
          stdout = summarizeStream(rawStdout, stdoutBytes, stdoutBudget, spillPath);
          stderr = summarizeStream(rawStderr, stderrBytes, stderrBudget, spillPath);
        }

        const emittedOutputPath = await identifyEmittedFilePath(workspaceRoot, emittedWorkspacePaths);
        outputFilePath = emittedOutputPath
          ?? (request.mode === 'readwrite'
            ? await identifyOutputFilePath(workspaceRoot, writtenWorkspacePaths)
            : undefined);
        assertStillActive();

        // 先计算候选持久化 cwd 并完成检查点落库与最终活跃性校验，
        // 全部成功后才同步原子提交 persistedCwd 与 persistedEnv，避免中途 abort/失败导致部分状态已落盘。
        let stateAnalysis: ReturnType<typeof analyzeShellStateChanges> | undefined;
        let hasCandidateCwd = false;
        let candidateCwd: string | undefined;
        let removedPersistedCwd: string | undefined;

        if (generation === runGeneration && !disposed) {
          stateAnalysis = analyzeShellStateChanges(request.command);
          // 仅当本次命令实际改变了工作目录（postExecEnv.PWD !== resolvedCwd）时才更新 persistedCwd，
          // 防止并发 readonly 命令在未执行 `cd` 时用旧起始目录覆盖另一条命令的 `cd` 结果。
          // 当调用方显式要求 `persistExplicitCwd`（如交互式 VFS 终端从指定子目录启动）且命令未主动 `cd` 时，
          // 同样经 `validateRealWorkspaceDir` 校验非符号链接后持久化该真实目录。
          if (
            !stateAnalysis.mutatedPwdDirectly
            && typeof postExecEnv.PWD === 'string'
            && postExecEnv.PWD !== resolvedCwd
          ) {
            if (postExecEnv.PWD === workspaceRoot) {
              hasCandidateCwd = true;
              candidateCwd = workspaceRoot;
            } else if (postExecEnv.PWD !== persistedCwd) {
              const validatedPostCwd = await validateRealWorkspaceDir(cwdRoot, postExecEnv.PWD);
              assertStillActive();
              if (validatedPostCwd !== null) {
                hasCandidateCwd = true;
                candidateCwd = validatedPostCwd;
              }
            }
          } else if (
            request.persistExplicitCwd
            && !stateAnalysis.mutatedPwdDirectly
            && explicitResolvedCwd !== undefined
          ) {
            if (explicitResolvedCwd === workspaceRoot) {
              hasCandidateCwd = true;
              candidateCwd = workspaceRoot;
            } else if (explicitResolvedCwd !== persistedCwd) {
              const validatedExplicitCwd = await validateRealWorkspaceDir(cwdRoot, explicitResolvedCwd);
              assertStillActive();
              if (validatedExplicitCwd !== null) {
                hasCandidateCwd = true;
                candidateCwd = validatedExplicitCwd;
              }
            }
          }
          if (
            !hasCandidateCwd
            && request.mode === 'readwrite'
            && persistedCwd !== workspaceRoot
            && generation === runGeneration
            && !disposed
          ) {
            const existingCwd = persistedCwd;
            const stillValid = await validateRealWorkspaceDir(cwdRoot, existingCwd);
            assertStillActive();
            if (!stillValid) {
              removedPersistedCwd = existingCwd;
            }
          }
        }

        // 将检查点落库放在所有可能抛错/中止的后置步骤之后，并传入 signal，
        // 避免中止或溢写失败时泄漏不可达检查点或误淘汰已有 FIFO 槽位。
        if (undoRecording) {
          const undoOutcome = await undoRecording.finalize({
            signal: request.signal,
            // 全局作用域可能写入工作区外，无法完整撤销：仅报告工作区内变更，不生成撤销检查点。
            storeCheckpoint: globalScope ? false : (request.recordUndoCheckpoint ?? true),
          });
          assertStillActive();
          if (undoOutcome.changedFiles.length > 0) {
            changedFiles = undoOutcome.changedFiles;
          }
          undoCheckpointId = undoOutcome.undoCheckpointId;
        }

        assertStillActive();
        if (stateAnalysis && generation === runGeneration && !disposed) {
          if (hasCandidateCwd && candidateCwd !== undefined) {
            persistedCwd = candidateCwd;
          } else if (removedPersistedCwd !== undefined && persistedCwd === removedPersistedCwd) {
            persistedCwd = defaultCwd;
          }
          persistedEnv = reconcilePersistedEnv(
            persistedEnv,
            startPersistedEnv,
            postExecEnv,
            initialBashEnv,
            stateAnalysis,
            exitCode,
          );
        }
      } catch (error) {
        undoRecording?.discard();
        assertStillActive();
        throw error;
      }

      const details: RunShellDetails = {
        command: request.command,
        cwd: resolvedCwd,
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

      return {
        exitCode,
        stdout,
        stderr,
        durationMs,
        truncated,
        ...(spillPath !== undefined ? { spillPath } : {}),
        ...(outputFilePath !== undefined ? { outputFilePath } : {}),
        ...(changedFiles !== undefined ? { changedFiles } : {}),
        ...(undoCheckpointId !== undefined ? { undoCheckpointId } : {}),
        details,
      };
    } finally {
      releaseLock?.();
    }
  }

  async function undoCheckpoint(
    checkpointId: string,
    undoOptions?: ShellUndoOptions,
  ): Promise<ShellUndoResult> {
    if (disposed) {
      return { ok: false, reason: 'not_found' };
    }
    let releaseLock: (() => void) | undefined;
    try {
      releaseLock = await acquireWriteLock();
    } catch {
      return { ok: false, reason: 'not_found' };
    }
    try {
      if (disposed) {
        return { ok: false, reason: 'not_found' };
      }
      const result = await undoStore.undoCheckpoint(checkpointId, undoOptions);
      if (result.ok && persistedCwd !== workspaceRoot && !disposed) {
        const capturedGen = generation;
        const candidateCwd = persistedCwd;
        const stillValid = await validateRealWorkspaceDir(
          candidateCwd.startsWith(`${workspaceRoot}/`) ? workspaceRoot : '/',
          candidateCwd,
        );
        if (!stillValid && generation === capturedGen && !disposed && persistedCwd === candidateCwd) {
          persistedCwd = defaultCwd;
        }
      }
      return result;
    } finally {
      releaseLock();
    }
  }

  function reset(): void {
    if (disposed) {
      throw new Error('Shell runner has been disposed.');
    }
    generation += 1;
    persistedCwd = defaultCwd;
    persistedEnv = {};
    undoStore.clear();
    sessionTmpFs = createShellTmpFs(tmpMaxBytes);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    generation += 1;
    persistedCwd = defaultCwd;
    persistedEnv = {};
    const reason = createAbortError('Shell runner disposed.');
    while (writeLockQueue.length > 0) {
      const waiter = writeLockQueue.shift()!;
      waiter.abortDispose(reason);
    }
    for (const controller of inFlightControllers) {
      controller.abort(reason);
    }
    inFlightControllers.clear();
    undoStore.dispose();
    sessionTmpFs = new InMemoryFs(undefined, { maxTotalBytes: 0 });
  }

  return {
    sessionId,
    workspaceRoot,
    exec,
    getState,
    resolveCurrentCwd,
    undoCheckpoint,
    reset,
    dispose,
  };
}

/** 清空会话虚拟 Shell 溢写输出目录（`/clear` 触发；不存在时静默忽略，符号链接仅解除链接不跟随）。 */
async function clearShellOutputs(sessionId: string): Promise<void> {
  if (!isValidSessionId(sessionId)) return;
  const dir = shellOutputsDirForSession(sessionId);
  try {
    let st;
    try {
      st = await vfs.lstat(dir);
    } catch (error) {
      if ((error as { code?: string })?.code === 'ENOENT') return;
      throw error;
    }
    if (st.isSymbolicLink()) {
      await vfs.unlink(dir);
    } else {
      await vfs.rm(dir, { recursive: true, force: true });
    }
  } catch (error) {
    console.warn('[shell] failed to clear shell outputs dir:', dir, error);
  }
}

export {
  DEFAULT_SHELL_TIMEOUT_MS,
  MAX_COMBINED_OUTPUT_BYTES,
  MAX_SHELL_COMMAND_BYTES,
  MAX_SHELL_TIMEOUT_MS,
  MAX_SINGLE_STREAM_BYTES,
  clearShellOutputs,
  createSessionShellRunner,
};
export type {
  SessionShellRunner,
  SessionShellRunnerOptions,
  ShellRunRequest,
  ShellRunResult,
  ShellRunnerExecutionLimits,
};
