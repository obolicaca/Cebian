// 虚拟 Shell 写时复制（CoW）撤销检查点存储：
// 在 `readwrite` 命令真正改写持久化工作区 `/workspaces/<sessionId>/` 前拍下原状态快照，
// 命令结束后计算用户可见的变更清单（`changedFiles`）与后置指纹，并提供带冲突预检的
// 原子还原能力（单会话 FIFO 双预算：最多 10 条检查点、总快照字节上限 10 MiB）。

import { vfs } from '@/lib/persistence/vfs';
import {
  escapesRootViaDotDot,
  hasForbiddenPathSegment,
  isContextArchivePath,
  isShellOutputsPath,
  isWithinPath,
  isWorkspacePathForSession,
  normalizePath,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import { isValidSessionId } from '@/lib/utils';
import type {
  ShellBeforeWorkspaceWriteHook,
  ShellFileChange,
  ShellFileChangeKind,
  ShellUndoOptions,
  ShellUndoResult,
  ShellWorkspaceMutationEvent,
} from './types';

interface ShellUndoStoreOptions {
  /** 单会话最多保留的撤销检查点数，默认 10。 */
  maxCheckpoints?: number;
  /** 单会话所有撤销检查点快照字节总上限，默认 10 MiB。 */
  maxTotalBytes?: number;
}

interface ShellUndoFinalizeResult {
  changedFiles: ShellFileChange[];
  undoCheckpointId?: string;
}

interface ShellUndoFinalizeOptions {
  /** 可选取消信号；若命令在落盘检查点前已中止，则跳过入库以避免占用 FIFO 槽位或淘汰旧检查点。 */
  signal?: AbortSignal;
  /** 是否将本次变更写入撤销检查点存储（默认 `true`）；设为 `false` 时仍计算 `changedFiles`，但跳过入库与 FIFO 淘汰。 */
  storeCheckpoint?: boolean;
}

interface ShellUndoRecording {
  /** 绑定到 `ShellVfsAdapter.onBeforeWorkspaceWrite` 的写前快照回调。 */
  onBeforeWorkspaceWrite: ShellBeforeWorkspaceWriteHook;
  /** 命令结束后生成变更清单并（在预算内且未中止时）写入检查点；多次调用幂等。 */
  finalize(options?: ShellUndoFinalizeOptions): Promise<ShellUndoFinalizeResult>;
  /** 命令异常中止且不暴露检查点时调用，立即释放暂存字节缓冲。 */
  discard(): void;
}

interface ShellUndoStore {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  /** 开启单次 `readwrite` 命令的写时复制记录会话。 */
  beginRecording(): ShellUndoRecording;
  /** 还原指定检查点；存在后续改动冲突且 `force !== true` 时不改写 VFS 并返回冲突路径清单。 */
  undoCheckpoint(checkpointId: string, options?: ShellUndoOptions): Promise<ShellUndoResult>;
  /** 当前仍存活（未被淘汰且未撤销）的检查点数量。 */
  getCheckpointCount(): number;
  /** 当前存活检查点占用的快照总字节数。 */
  getTotalSnapshotBytes(): number;
  /** 清空所有检查点与已撤销记录（`/clear` 或重置沙箱状态时调用）。 */
  clear(): void;
  /** 销毁存储并释放全部字节缓冲（会话删除 / 执行器销毁时调用）。 */
  dispose(): void;
}

type VfsStats = Awaited<ReturnType<typeof vfs.lstat>>;

type PreSnapshot =
  | { kind: 'absent' }
  | { kind: 'dir' }
  | { kind: 'symlink'; target: string }
  | { kind: 'file'; bytes: Uint8Array; sha256: string; mode: number; mtimeMs: number }
  | { kind: 'file-unbuffered'; size: number; sha256: string; mode: number; mtimeMs: number }
  | { kind: 'file-oversized'; size: number; mode: number; mtimeMs: number };

type RestorablePreSnapshot =
  | { kind: 'absent' }
  | { kind: 'dir' }
  | { kind: 'symlink'; target: string }
  | { kind: 'file'; bytes: Uint8Array; sha256: string; mode: number; mtimeMs: number };

type PostFingerprint =
  | { kind: 'absent' }
  | { kind: 'dir' }
  | { kind: 'symlink'; target: string }
  | { kind: 'file'; size: number; sha256: string; mode: number; mtimeMs: number }
  | { kind: 'file-oversized'; size: number; mode: number; mtimeMs: number };

interface UndoEntry {
  pre: RestorablePreSnapshot;
  post: PostFingerprint;
  metadataTracked: boolean;
}

interface StoredCheckpoint {
  id: string;
  entries: Map<string, UndoEntry>;
  changedFiles: ShellFileChange[];
  snapshotBytes: number;
}

const DEFAULT_MAX_UNDO_CHECKPOINTS = 10;
const DEFAULT_MAX_UNDO_BYTES = 10 * 1024 * 1024;
const MAX_UNDONE_HISTORY = 64;
const MAX_TREE_DEPTH = 128;

const textEncoder = new TextEncoder();

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  if (error instanceof Error) {
    const match = /^([A-Z]+):/.exec(error.message);
    if (match) return match[1];
  }
  return undefined;
}

function isEnoent(error: unknown): boolean {
  return errorCodeOf(error) === 'ENOENT';
}

function isEnotdir(error: unknown): boolean {
  return errorCodeOf(error) === 'ENOTDIR';
}

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function parentDir(absPath: string): string {
  const idx = absPath.lastIndexOf('/');
  return idx <= 0 ? '/' : absPath.slice(0, idx);
}

function pathDepth(absPath: string): number {
  if (absPath === '/') return 0;
  return absPath.split('/').filter(Boolean).length;
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareDeepestFirst(a: string, b: string): number {
  const diff = pathDepth(b) - pathDepth(a);
  return diff !== 0 ? diff : comparePaths(a, b);
}

function compareShallowestFirst(a: string, b: string): number {
  const diff = pathDepth(a) - pathDepth(b);
  return diff !== 0 ? diff : comparePaths(a, b);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // 拷贝到独立 ArrayBuffer 视图以满足严格 BufferSource 类型约束并避免共享大缓冲区切片问题
  const view = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : bytes.slice();
  const digest = await crypto.subtle.digest('SHA-256', view as BufferSource);
  const out = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < out.length; i++) {
    hex += out[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function readBytes(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  return textEncoder.encode(String(raw));
}

function listWorkspaceAncestors(absPath: string, workspaceRoot: string): string[] {
  if (!absPath.startsWith(`${workspaceRoot}/`)) return [];
  const rel = absPath.slice(workspaceRoot.length + 1);
  const parts = rel.split('/').filter(Boolean);
  const ancestors: string[] = [];
  let current = workspaceRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    current = `${current}/${parts[i]}`;
    ancestors.push(current);
  }
  return ancestors;
}

function isPureDirectoryChange(pre: PreSnapshot, post: PostFingerprint): boolean {
  return (pre.kind === 'absent' && post.kind === 'dir')
    || (pre.kind === 'dir' && post.kind === 'absent');
}

function hasDotDotAfterRegularSegment(rawTarget: string): boolean {
  let sawRegular = false;
  for (const seg of rawTarget.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (sawRegular) return true;
    } else {
      sawRegular = true;
    }
  }
  return false;
}

function depthWithinRoot(absPath: string, root: string): number {
  if (!absPath || absPath === root) return 0;
  if (!absPath.startsWith(`${root}/`)) return 0;
  return absPath.slice(root.length + 1).split('/').filter(Boolean).length;
}

function assertSymlinkTargetWithinWorkspace(
  rawTarget: string,
  linkAbsPath: string,
  workspaceRoot: string,
): void {
  if (!rawTarget || rawTarget.includes('\0') || hasForbiddenPathSegment(rawTarget) || rawTarget.startsWith('~\\')) {
    throw new Error(`Refusing to restore unsafe symlink target for ${linkAbsPath}`);
  }
  if (hasDotDotAfterRegularSegment(rawTarget)) {
    throw new Error(`Refusing to restore symlink target with unsafe traversal for ${linkAbsPath}`);
  }
  const linkDir = parentDir(linkAbsPath);
  const isAbsolute = rawTarget.startsWith('/') || rawTarget === '~' || rawTarget.startsWith('~/');
  const resolved = isAbsolute ? normalizePath(rawTarget) : normalizePath(`${linkDir}/${rawTarget}`);
  if (hasForbiddenPathSegment(resolved) || !isWithinPath(resolved, workspaceRoot)) {
    throw new Error(`Refusing to restore symlink escaping session workspace: ${linkAbsPath}`);
  }
  if (escapesRootViaDotDot(rawTarget, workspaceRoot, depthWithinRoot(linkDir, workspaceRoot))) {
    throw new Error(`Refusing to restore symlink traversing outside workspace: ${linkAbsPath}`);
  }
}

function preSnapshotByteSize(pre: RestorablePreSnapshot): number {
  if (pre.kind === 'file') return pre.bytes.byteLength;
  if (pre.kind === 'symlink') return utf8ByteLength(pre.target);
  return 0;
}

function isPrePostEqual(
  pre: PreSnapshot,
  post: PostFingerprint,
  metadataTracked: boolean,
): boolean {
  if (pre.kind === 'absent' && post.kind === 'absent') return true;
  if (pre.kind === 'dir' && post.kind === 'dir') return true;
  if (pre.kind === 'symlink' && post.kind === 'symlink') {
    return pre.target === post.target;
  }
  if (
    (pre.kind === 'file' || pre.kind === 'file-unbuffered')
    && post.kind === 'file'
  ) {
    const preSize = pre.kind === 'file' ? pre.bytes.byteLength : pre.size;
    if (preSize !== post.size || pre.sha256 !== post.sha256 || pre.mode !== post.mode) {
      return false;
    }
    return metadataTracked ? pre.mtimeMs === post.mtimeMs : true;
  }
  if (pre.kind === 'file-oversized' && post.kind === 'file-oversized') {
    return pre.size === post.size && pre.mode === post.mode && pre.mtimeMs === post.mtimeMs;
  }
  return false;
}

function classifyChange(pre: PreSnapshot, post: PostFingerprint): ShellFileChangeKind {
  if (pre.kind === 'absent') return 'created';
  if (post.kind === 'absent') return 'deleted';
  return 'modified';
}

function postMatchesLive(
  post: PostFingerprint,
  live: PostFingerprint,
  metadataTracked: boolean,
): boolean {
  if (post.kind !== live.kind) return false;
  switch (post.kind) {
    case 'absent':
    case 'dir':
      return true;
    case 'symlink':
      return post.target === (live as Extract<PostFingerprint, { kind: 'symlink' }>).target;
    case 'file': {
      const cur = live as Extract<PostFingerprint, { kind: 'file' }>;
      if (post.size !== cur.size || post.sha256 !== cur.sha256 || post.mode !== cur.mode) {
        return false;
      }
      return metadataTracked ? post.mtimeMs === cur.mtimeMs : true;
    }
    case 'file-oversized': {
      const cur = live as Extract<PostFingerprint, { kind: 'file-oversized' }>;
      return post.size === cur.size && post.mode === cur.mode && post.mtimeMs === cur.mtimeMs;
    }
  }
}

/**
 * 创建会话级写时复制（CoW）撤销检查点存储。
 *
 * 硬不变量：
 * 1. 所有快照读取与还原写入严格限定在 `/workspaces/<sessionId>/` 内，绝不触碰工作区根本身、
 *    `.shell-outputs/`、`.context-archive/`、其他会话或受保护 `~/.cebian/*`；
 * 2. 遍历与删除一律使用 `lstat`，永不跟随符号链接；
 * 3. 单会话检查点受条数（默认 10）与快照总字节（默认 10 MiB）双重 FIFO 上限约束，
 *    单次命令快照超限时优雅跳过存储且立即释放内存缓冲，绝不令命令失败。
 */
function createShellUndoStore(
  sessionId: string,
  options: ShellUndoStoreOptions = {},
): ShellUndoStore {
  if (!isValidSessionId(sessionId)) {
    throw new Error(`Invalid sessionId for createShellUndoStore: ${sessionId}`);
  }
  const maxCheckpoints = options.maxCheckpoints ?? DEFAULT_MAX_UNDO_CHECKPOINTS;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_UNDO_BYTES;
  if (!Number.isSafeInteger(maxCheckpoints) || maxCheckpoints < 0) {
    throw new RangeError(`maxCheckpoints must be a non-negative safe integer, got: ${maxCheckpoints}`);
  }
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 0) {
    throw new RangeError(`maxTotalBytes must be a non-negative safe integer, got: ${maxTotalBytes}`);
  }

  const workspaceRoot = workspaceRootForSession(sessionId);
  const checkpoints = new Map<string, StoredCheckpoint>();
  const undoneIds = new Set<string>();
  let totalSnapshotBytes = 0;
  let disposed = false;
  let storeGeneration = 0;
  let undoQueue: Promise<unknown> = Promise.resolve();

  function normalizeSessionWorkspacePath(rawPath: string): string | null {
    if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || rawPath.includes('\0')) return null;
    if (hasForbiddenPathSegment(rawPath)) return null;
    if (escapesRootViaDotDot(rawPath, workspaceRoot, 0)) return null;
    const norm = normalizePath(rawPath);
    if (!isWorkspacePathForSession(norm, sessionId)) return null;
    return norm;
  }

  function isTrackablePath(rawPath: string): string | null {
    const norm = normalizeSessionWorkspacePath(rawPath);
    if (!norm) return null;
    if (isShellOutputsPath(norm) || isContextArchivePath(norm)) return null;
    return norm;
  }

  function assertSafeUndoPath(rawPath: string): string {
    const safe = isTrackablePath(rawPath);
    if (!safe) {
      throw new Error(`Undo path escapes session workspace boundary: ${rawPath}`);
    }
    return safe;
  }

  /**
   * 逐级 `lstat` 校验 `workspaceRoot` 到 `parentDir(absPath)` 之间的每个祖先节点均为真实目录
   * （绝非符号链接），防止 POSIX / LightningFS 的 `lstat` / `unlink` / `readdir` 穿透中间符号链接
   * 误读或误删无关目录中的文件。
   */
  async function hasOnlyRealDirAncestors(absPath: string): Promise<boolean> {
    const dirs = [workspaceRoot, ...listWorkspaceAncestors(absPath, workspaceRoot)];
    for (const dir of dirs) {
      try {
        const st = await vfs.lstat(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) return false;
      } catch (error) {
        if (isEnoent(error) || isEnotdir(error)) return false;
        throw error;
      }
    }
    return true;
  }

  async function inspectPostState(absPath: string, allowOversizedSkip: boolean): Promise<PostFingerprint> {
    if (!(await hasOnlyRealDirAncestors(absPath))) {
      return { kind: 'absent' };
    }
    let st: VfsStats;
    try {
      st = await vfs.lstat(absPath);
    } catch (error) {
      if (isEnoent(error) || isEnotdir(error)) {
        return { kind: 'absent' };
      }
      throw error;
    }
    if (st.isSymbolicLink()) {
      const target = await vfs.readlink(absPath);
      return { kind: 'symlink', target };
    }
    if (st.isDirectory()) {
      return { kind: 'dir' };
    }
    const size = typeof st.size === 'number' ? st.size : 0;
    const mode = typeof st.mode === 'number' ? st.mode : 0o644;
    const mtimeMs = typeof st.mtimeMs === 'number' ? st.mtimeMs : 0;
    if (allowOversizedSkip && size > maxTotalBytes) {
      return { kind: 'file-oversized', size, mode, mtimeMs };
    }
    const raw = await vfs.readFile(absPath);
    const bytes = readBytes(raw);
    const sha256 = await sha256Hex(bytes);
    return { kind: 'file', size: bytes.byteLength, sha256, mode, mtimeMs };
  }

  async function removeWorkspaceTreeSafely(
    absPath: string,
    depth = 0,
    shouldAbort?: () => boolean,
  ): Promise<void> {
    if (shouldAbort?.()) return;
    if (depth > MAX_TREE_DEPTH) {
      throw new Error(`Directory nesting too deep while undoing: ${absPath}`);
    }
    const safePath = assertSafeUndoPath(absPath);
    if (depth === 0 && !(await hasOnlyRealDirAncestors(safePath))) {
      return;
    }
    if (shouldAbort?.()) return;
    let st: VfsStats;
    try {
      st = await vfs.lstat(safePath);
    } catch (error) {
      if (isEnoent(error) || isEnotdir(error)) return;
      throw error;
    }
    if (shouldAbort?.()) return;
    if (st.isSymbolicLink() || st.isFile()) {
      await vfs.unlink(safePath);
      return;
    }
    if (!st.isDirectory()) return;
    const entries = await vfs.readdir(safePath);
    for (const name of entries) {
      if (shouldAbort?.()) return;
      if (name === '.' || name === '..') continue;
      await removeWorkspaceTreeSafely(`${safePath}/${name}`, depth + 1, shouldAbort);
    }
    if (shouldAbort?.()) return;
    await vfs.rmdir(safePath);
  }

  async function ensureRealDirAncestors(
    targetDir: string,
    force: boolean,
    shouldAbort?: () => boolean,
  ): Promise<boolean> {
    if (shouldAbort?.()) return false;
    // 先确保会话工作区根本身存在且为真实目录
    let rootStat: VfsStats | null = null;
    try {
      rootStat = await vfs.lstat(workspaceRoot);
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
    if (shouldAbort?.()) return false;
    if (!rootStat) {
      await vfs.mkdir(workspaceRoot, { recursive: true });
    } else if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(`Workspace root is not a real directory: ${workspaceRoot}`);
    }

    if (targetDir === workspaceRoot) return !shouldAbort?.();
    const safeDir = assertSafeUndoPath(targetDir);
    const chain = [...listWorkspaceAncestors(safeDir, workspaceRoot), safeDir];
    for (const dir of chain) {
      if (shouldAbort?.()) return false;
      let st: VfsStats | null = null;
      try {
        st = await vfs.lstat(dir);
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
      if (shouldAbort?.()) return false;
      if (!st) {
        await vfs.mkdir(dir, { recursive: false });
        continue;
      }
      if (st.isDirectory() && !st.isSymbolicLink()) continue;
      if (!force) {
        throw new Error(`Ancestor directory conflict while undoing: ${dir}`);
      }
      await vfs.unlink(dir);
      if (shouldAbort?.()) return false;
      await vfs.mkdir(dir, { recursive: false });
    }
    return !shouldAbort?.();
  }

  async function collectUntrackedDescendants(
    dirPath: string,
    trackedPaths: ReadonlyMap<string, UndoEntry>,
    conflicts: Set<string>,
    depth = 0,
  ): Promise<void> {
    if (depth > MAX_TREE_DEPTH) {
      conflicts.add(dirPath);
      return;
    }
    if (depth === 0) {
      if (!(await hasOnlyRealDirAncestors(dirPath))) return;
      try {
        const selfStat = await vfs.lstat(dirPath);
        if (selfStat.isSymbolicLink() || !selfStat.isDirectory()) return;
      } catch (error) {
        if (isEnoent(error) || isEnotdir(error)) return;
        throw error;
      }
    }
    let names: string[];
    try {
      names = await vfs.readdir(dirPath);
    } catch (error) {
      if (isEnoent(error) || isEnotdir(error)) return;
      throw error;
    }
    for (const name of names) {
      if (name === '.' || name === '..') continue;
      const childPath = `${dirPath}/${name}`;
      if (!trackedPaths.has(childPath)) {
        conflicts.add(childPath);
        continue;
      }
      let st: VfsStats;
      try {
        st = await vfs.lstat(childPath);
      } catch (error) {
        if (isEnoent(error)) continue;
        throw error;
      }
      if (st.isDirectory() && !st.isSymbolicLink()) {
        await collectUntrackedDescendants(childPath, trackedPaths, conflicts, depth + 1);
      }
    }
  }

  function recordUndoneId(checkpointId: string): void {
    undoneIds.add(checkpointId);
    while (undoneIds.size > MAX_UNDONE_HISTORY) {
      const oldest = undoneIds.values().next().value;
      if (oldest === undefined) break;
      undoneIds.delete(oldest);
    }
  }

  function storeCheckpoint(checkpoint: StoredCheckpoint): void {
    while (
      checkpoints.size >= maxCheckpoints
      || (checkpoints.size > 0 && totalSnapshotBytes + checkpoint.snapshotBytes > maxTotalBytes)
    ) {
      const oldestKey = checkpoints.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = checkpoints.get(oldestKey)!;
      checkpoints.delete(oldestKey);
      totalSnapshotBytes = Math.max(0, totalSnapshotBytes - oldest.snapshotBytes);
      oldest.entries.clear();
    }
    checkpoints.set(checkpoint.id, checkpoint);
    totalSnapshotBytes += checkpoint.snapshotBytes;
  }

  function beginRecording(): ShellUndoRecording {
    const recordingGeneration = storeGeneration;
    const preSnapshots = new Map<string, PreSnapshot>();
    const metadataTouchedPaths = new Set<string>();
    let recordedBytes = 0;
    let overflowed = false;
    let invalid = false;
    let finalized = false;
    let discarded = false;
    let cachedResult: ShellUndoFinalizeResult | undefined;

    function markOverflow(): void {
      if (overflowed) return;
      overflowed = true;
      recordedBytes = 0;
      for (const [path, snap] of preSnapshots.entries()) {
        if (snap.kind === 'file') {
          preSnapshots.set(path, {
            kind: 'file-unbuffered',
            size: snap.bytes.byteLength,
            sha256: snap.sha256,
            mode: snap.mode,
            mtimeMs: snap.mtimeMs,
          });
        }
      }
    }

    async function snapshotSinglePath(absPath: string): Promise<void> {
      const safePath = isTrackablePath(absPath);
      if (!safePath || preSnapshots.has(safePath)) return;

      if (!(await hasOnlyRealDirAncestors(safePath))) {
        preSnapshots.set(safePath, { kind: 'absent' });
        return;
      }

      let st: VfsStats;
      try {
        st = await vfs.lstat(safePath);
      } catch (error) {
        if (isEnoent(error) || isEnotdir(error)) {
          preSnapshots.set(safePath, { kind: 'absent' });
          return;
        }
        throw error;
      }

      if (st.isSymbolicLink()) {
        const target = await vfs.readlink(safePath);
        const targetBytes = utf8ByteLength(target);
        if (!overflowed && recordedBytes + targetBytes > maxTotalBytes) {
          markOverflow();
        }
        if (!overflowed) {
          recordedBytes += targetBytes;
        }
        preSnapshots.set(safePath, { kind: 'symlink', target });
        return;
      }

      if (st.isDirectory()) {
        preSnapshots.set(safePath, { kind: 'dir' });
        return;
      }

      const mode = typeof st.mode === 'number' ? st.mode : 0o644;
      const mtimeMs = typeof st.mtimeMs === 'number' ? st.mtimeMs : 0;
      const statSize = typeof st.size === 'number' ? st.size : 0;

      if (statSize > maxTotalBytes) {
        markOverflow();
        preSnapshots.set(safePath, { kind: 'file-oversized', size: statSize, mode, mtimeMs });
        return;
      }
      if (!overflowed && recordedBytes + statSize > maxTotalBytes) {
        markOverflow();
      }

      const raw = await vfs.readFile(safePath);
      const bytes = readBytes(raw);
      if (!overflowed && recordedBytes + bytes.byteLength > maxTotalBytes) {
        markOverflow();
      }
      const sha256 = await sha256Hex(bytes);
      if (overflowed) {
        preSnapshots.set(safePath, {
          kind: 'file-unbuffered',
          size: bytes.byteLength,
          sha256,
          mode,
          mtimeMs,
        });
      } else {
        const copy = bytes.slice();
        recordedBytes += copy.byteLength;
        preSnapshots.set(safePath, {
          kind: 'file',
          bytes: copy,
          sha256,
          mode,
          mtimeMs,
        });
      }
    }

    /**
     * 递归拍下目录子树内全部当前节点的前置快照，同时返回相对路径清单（供 `move` 映射到目标子树）。
     * 全程使用 `lstat`，绝不跟随符号链接。
     */
    async function snapshotSubtreeAndCollectRelPaths(
      rootPath: string,
      relPrefix = '',
      depth = 0,
    ): Promise<string[]> {
      if (depth > MAX_TREE_DEPTH) {
        invalid = true;
        return [];
      }
      const safePath = isTrackablePath(rootPath);
      if (!safePath) return [];

      await snapshotSinglePath(safePath);

      if (depth === 0 && !(await hasOnlyRealDirAncestors(safePath))) return [];

      let st: VfsStats;
      try {
        st = await vfs.lstat(safePath);
      } catch (error) {
        if (isEnoent(error) || isEnotdir(error)) return [];
        throw error;
      }
      if (!st.isDirectory() || st.isSymbolicLink()) return [];

      const relPaths: string[] = [];
      const names = await vfs.readdir(safePath);
      for (const name of names) {
        if (name === '.' || name === '..') continue;
        const childAbs = `${safePath}/${name}`;
        const childRel = relPrefix ? `${relPrefix}/${name}` : name;
        relPaths.push(childRel);
        const nested = await snapshotSubtreeAndCollectRelPaths(childAbs, childRel, depth + 1);
        relPaths.push(...nested);
      }
      return relPaths;
    }

    /**
     * 只读遍历会话工作区内任意目录（包含被排除追踪的 `.shell-outputs/` 与 `.context-archive/`）
     * 以收集相对子路径清单，供跨排除目录的 `move` 预拍目标子树前置状态；绝不跟随符号链接。
     */
    async function collectWorkspaceSubtreeRelPaths(
      rootPath: string,
      relPrefix = '',
      depth = 0,
    ): Promise<string[]> {
      if (depth > MAX_TREE_DEPTH) {
        invalid = true;
        return [];
      }
      const safePath = normalizeSessionWorkspacePath(rootPath);
      if (!safePath) return [];
      if (depth === 0 && !(await hasOnlyRealDirAncestors(safePath))) return [];

      let st: VfsStats;
      try {
        st = await vfs.lstat(safePath);
      } catch (error) {
        if (isEnoent(error) || isEnotdir(error)) return [];
        throw error;
      }
      if (!st.isDirectory() || st.isSymbolicLink()) return [];

      const relPaths: string[] = [];
      const names = await vfs.readdir(safePath);
      for (const name of names) {
        if (name === '.' || name === '..') continue;
        const childAbs = `${safePath}/${name}`;
        const childRel = relPrefix ? `${relPrefix}/${name}` : name;
        relPaths.push(childRel);
        const nested = await collectWorkspaceSubtreeRelPaths(childAbs, childRel, depth + 1);
        relPaths.push(...nested);
      }
      return relPaths;
    }

    async function snapshotMissingAncestors(absPath: string): Promise<void> {
      const safePath = isTrackablePath(absPath);
      if (!safePath) return;
      const ancestors = listWorkspaceAncestors(safePath, workspaceRoot);
      if (ancestors.length === 0) return;

      // 先校验工作区根为真实目录，再自顶向下逐级 lstat 祖先目录：
      // 遇到符号链接/非目录立即终止（防穿透与自环栈溢出），遇到缺失则将当前及更深未快照祖先标为 absent 并终止。
      try {
        const rootStat = await vfs.lstat(workspaceRoot);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
      } catch (error) {
        if (isEnoent(error) || isEnotdir(error)) {
          for (const anc of ancestors) {
            if (!preSnapshots.has(anc)) {
              preSnapshots.set(anc, { kind: 'absent' });
            }
          }
          return;
        }
        throw error;
      }

      for (let i = 0; i < ancestors.length; i++) {
        const anc = ancestors[i];
        try {
          const st = await vfs.lstat(anc);
          if (st.isSymbolicLink() || !st.isDirectory()) {
            break;
          }
        } catch (error) {
          if (isEnoent(error) || isEnotdir(error)) {
            for (let j = i; j < ancestors.length; j++) {
              if (!preSnapshots.has(ancestors[j])) {
                preSnapshots.set(ancestors[j], { kind: 'absent' });
              }
            }
            break;
          }
          throw error;
        }
      }
    }

    const onBeforeWorkspaceWrite: ShellBeforeWorkspaceWriteHook = async (
      event: ShellWorkspaceMutationEvent,
    ): Promise<void> => {
      if (finalized || discarded || disposed || invalid) return;
      try {
        switch (event.kind) {
          case 'mkdir': {
            await snapshotMissingAncestors(event.path);
            await snapshotSinglePath(event.path);
            break;
          }
          case 'delete': {
            await snapshotSubtreeAndCollectRelPaths(event.path);
            break;
          }
          case 'move': {
            await snapshotSubtreeAndCollectRelPaths(event.path);
            if (event.sourcePath) {
              const srcSafe = isTrackablePath(event.sourcePath);
              const dstSafe = isTrackablePath(event.path);
              if (srcSafe) {
                const relChildren = await snapshotSubtreeAndCollectRelPaths(srcSafe);
                if (dstSafe) {
                  for (const rel of relChildren) {
                    await snapshotSinglePath(`${dstSafe}/${rel}`);
                  }
                }
              } else if (dstSafe) {
                const srcWorkspace = normalizeSessionWorkspacePath(event.sourcePath);
                if (srcWorkspace) {
                  const relChildren = await collectWorkspaceSubtreeRelPaths(srcWorkspace);
                  for (const rel of relChildren) {
                    await snapshotSinglePath(`${dstSafe}/${rel}`);
                  }
                }
              }
            }
            break;
          }
          case 'metadata': {
            const safe = isTrackablePath(event.path);
            if (safe) {
              metadataTouchedPaths.add(safe);
              await snapshotSinglePath(safe);
            }
            break;
          }
          case 'write':
          case 'append':
          case 'symlink':
          case 'link': {
            await snapshotSinglePath(event.path);
            break;
          }
        }
      } catch (error) {
        invalid = true;
        preSnapshots.clear();
        recordedBytes = 0;
        console.warn('[shell-undo] failed to snapshot workspace path before write:', event, error);
      }
    };

    async function finalize(options?: ShellUndoFinalizeOptions): Promise<ShellUndoFinalizeResult> {
      if (finalized) return cachedResult ?? { changedFiles: [] };
      finalized = true;
      if (discarded || disposed || invalid || options?.signal?.aborted || preSnapshots.size === 0) {
        preSnapshots.clear();
        cachedResult = { changedFiles: [] };
        return cachedResult;
      }

      const rawChanges = new Map<string, { pre: PreSnapshot; post: PostFingerprint; kind: ShellFileChangeKind; metadataTracked: boolean }>();
      for (const [absPath, pre] of preSnapshots.entries()) {
        if (discarded || disposed || options?.signal?.aborted) {
          preSnapshots.clear();
          cachedResult = { changedFiles: [] };
          return cachedResult;
        }
        const metadataTracked = metadataTouchedPaths.has(absPath);
        const post = await inspectPostState(absPath, pre.kind === 'file-oversized');
        if (isPrePostEqual(pre, post, metadataTracked)) continue;
        rawChanges.set(absPath, {
          pre,
          post,
          kind: classifyChange(pre, post),
          metadataTracked,
        });
      }

      // 释放未变更路径与录制态临时 Map / Set
      preSnapshots.clear();
      metadataTouchedPaths.clear();

      if (discarded || disposed || options?.signal?.aborted || rawChanges.size === 0) {
        cachedResult = { changedFiles: [] };
        return cachedResult;
      }

      const changedPaths = [...rawChanges.keys()];
      const changedFiles: ShellFileChange[] = [];
      for (const absPath of changedPaths) {
        const change = rawChanges.get(absPath)!;
        if (isPureDirectoryChange(change.pre, change.post)) {
          const prefix = `${absPath}/`;
          const hasChangedDescendant = changedPaths.some((other) => other.startsWith(prefix));
          if (hasChangedDescendant) continue;
        }
        changedFiles.push({ path: absPath, kind: change.kind });
      }
      changedFiles.sort((a, b) => comparePaths(a.path, b.path));

      if (
        options?.storeCheckpoint === false
        || overflowed
        || disposed
        || storeGeneration !== recordingGeneration
        || options?.signal?.aborted
        || maxCheckpoints <= 0
      ) {
        cachedResult = { changedFiles };
        return cachedResult;
      }

      const entries = new Map<string, UndoEntry>();
      let snapshotBytes = 0;
      let restorable = true;
      for (const [absPath, change] of rawChanges.entries()) {
        if (change.pre.kind === 'file-unbuffered' || change.pre.kind === 'file-oversized') {
          restorable = false;
          break;
        }
        snapshotBytes += preSnapshotByteSize(change.pre);
        entries.set(absPath, {
          pre: change.pre,
          post: change.post,
          metadataTracked: change.metadataTracked,
        });
      }

      if (!restorable || snapshotBytes > maxTotalBytes) {
        entries.clear();
        cachedResult = { changedFiles };
        return cachedResult;
      }

      const id = crypto.randomUUID();
      storeCheckpoint({
        id,
        entries,
        changedFiles: changedFiles.map((c) => ({ ...c })),
        snapshotBytes,
      });

      cachedResult = {
        changedFiles,
        undoCheckpointId: id,
      };
      return cachedResult;
    }

    function discard(): void {
      if (discarded) return;
      discarded = true;
      finalized = true;
      preSnapshots.clear();
      metadataTouchedPaths.clear();
      recordedBytes = 0;
    }

    return {
      onBeforeWorkspaceWrite,
      finalize,
      discard,
    };
  }

  async function undoCheckpointInternal(
    checkpointId: string,
    options?: ShellUndoOptions,
  ): Promise<ShellUndoResult> {
    if (disposed || typeof checkpointId !== 'string' || !checkpointId) {
      return { ok: false, reason: 'not_found' };
    }
    if (undoneIds.has(checkpointId)) {
      return { ok: false, reason: 'already_undone' };
    }
    const checkpoint = checkpoints.get(checkpointId);
    if (!checkpoint) {
      return { ok: false, reason: 'not_found' };
    }

    const capturedGeneration = storeGeneration;
    const isStale = () => disposed || storeGeneration !== capturedGeneration;
    // 拷贝一份独立条目快照，避免并发 clear()/dispose() 改变集合结构，同时在每个写入点校验 isStale() 立即中止
    const entries = new Map(checkpoint.entries);
    const restored = checkpoint.changedFiles.map((change) => ({ ...change }));
    const force = options?.force === true;

    // 0. 同步预检：在进入任何冲突探测或 VFS 变更前校验全部路径与待恢复符号链接目标，
    //    避免第一阶段拆除文件后才在第三阶段因符号链接越界抛错而留下半还原状态。
    for (const [absPath, entry] of entries.entries()) {
      const safePath = assertSafeUndoPath(absPath);
      if (entry.pre.kind === 'symlink') {
        assertSymlinkTargetWithinWorkspace(entry.pre.target, safePath, workspaceRoot);
      }
    }

    try {
      // 1. 撤销前冲突预检：逐条比对当前 VFS 状态与命令结束时的后置指纹，发现后续变更则零副作用返回
      if (!force) {
        const conflicts = new Set<string>();
        for (const [absPath, entry] of entries.entries()) {
          if (isStale()) return { ok: false, reason: 'not_found' };
          const safePath = assertSafeUndoPath(absPath);

          // 需要恢复的条目，先校验工作区根为真实目录，再自顶向下逐级 lstat 祖先目录
          // （不因 entries.has(anc) 跳过 lstat，遇到缺失/非目录/符号链接立即 break，
          // 防止穿透中间符号链接或在自引用符号链接上触发递归栈溢出）。
          if (entry.pre.kind !== 'absent') {
            const ancestors = listWorkspaceAncestors(safePath, workspaceRoot);
            if (ancestors.length > 0) {
              let rootIsRealDir = false;
              try {
                const rootStat = await vfs.lstat(workspaceRoot);
                rootIsRealDir = !rootStat.isSymbolicLink() && rootStat.isDirectory();
              } catch (error) {
                if (!isEnoent(error) && !isEnotdir(error)) throw error;
              }
              if (isStale()) return { ok: false, reason: 'not_found' };
              if (!rootIsRealDir) {
                // 工作区根缺失/非目录/符号链接时跳过所有深层 lstat（防穿透），同时把未追踪的顶层祖先记为冲突。
                if (!entries.has(ancestors[0])) conflicts.add(ancestors[0]);
              } else {
                for (const anc of ancestors) {
                  try {
                    const ancStat = await vfs.lstat(anc);
                    if (ancStat.isSymbolicLink() || !ancStat.isDirectory()) {
                      if (!entries.has(anc)) conflicts.add(anc);
                      break;
                    }
                  } catch (error) {
                    if (isEnoent(error) || isEnotdir(error)) {
                      if (!entries.has(anc)) conflicts.add(anc);
                      break;
                    }
                    throw error;
                  }
                }
              }
            }
          }
          if (isStale()) return { ok: false, reason: 'not_found' };

          const live = await inspectPostState(safePath, entry.post.kind === 'file-oversized');
          if (isStale()) return { ok: false, reason: 'not_found' };
          if (!postMatchesLive(entry.post, live, entry.metadataTracked)) {
            conflicts.add(safePath);
            continue;
          }

          // 若该命令新建了目录且撤销需要删除它，确认目录内不存在后续步骤新增的未追踪子项
          if (entry.post.kind === 'dir' && entry.pre.kind !== 'dir') {
            await collectUntrackedDescendants(safePath, entries, conflicts);
          }
        }

        if (isStale()) {
          return { ok: false, reason: 'not_found' };
        }
        if (conflicts.size > 0) {
          return {
            ok: false,
            reason: 'conflict',
            conflicts: [...conflicts].sort(comparePaths),
          };
        }
      }

      if (isStale()) {
        return { ok: false, reason: 'not_found' };
      }

      // 2. 第一阶段（自深向浅拆除）：删除本次命令新建的条目，以及与原类型不兼容的占位条目。
      //    先逐级校验祖先均为真实目录，绝不穿透中间符号链接误删无关目录中的文件。
      const allPathsDeepest = [...entries.keys()].sort(compareDeepestFirst);
      for (const absPath of allPathsDeepest) {
        if (isStale()) return { ok: false, reason: 'not_found' };
        const safePath = assertSafeUndoPath(absPath);
        const entry = entries.get(absPath)!;
        if (!(await hasOnlyRealDirAncestors(safePath))) continue;
        if (isStale()) return { ok: false, reason: 'not_found' };

        let curStat: VfsStats;
        try {
          curStat = await vfs.lstat(safePath);
        } catch (error) {
          if (isEnoent(error) || isEnotdir(error)) continue;
          throw error;
        }
        if (isStale()) return { ok: false, reason: 'not_found' };

        const needsRemoval =
          entry.pre.kind === 'absent'
          || entry.pre.kind === 'symlink'
          || (entry.pre.kind === 'dir' && (!curStat.isDirectory() || curStat.isSymbolicLink()))
          || (entry.pre.kind === 'file' && (!curStat.isFile() || curStat.isSymbolicLink()));

        if (!needsRemoval) continue;

        if (curStat.isSymbolicLink() || curStat.isFile()) {
          await vfs.unlink(safePath);
        } else if (curStat.isDirectory()) {
          await removeWorkspaceTreeSafely(safePath, 0, isStale);
        }
      }

      // 3. 第二阶段（自浅向深重建目录）：恢复命令删除或覆盖的目录结构
      const dirPathsShallowest = [...entries.entries()]
        .filter(([, entry]) => entry.pre.kind === 'dir')
        .map(([path]) => path)
        .sort(compareShallowestFirst);

      for (const dirPath of dirPathsShallowest) {
        if (isStale()) return { ok: false, reason: 'not_found' };
        const safePath = assertSafeUndoPath(dirPath);
        if (!(await ensureRealDirAncestors(parentDir(safePath), force, isStale))) {
          return { ok: false, reason: 'not_found' };
        }
        let existing: VfsStats | null = null;
        try {
          existing = await vfs.lstat(safePath);
        } catch (error) {
          if (!isEnoent(error)) throw error;
        }
        if (isStale()) return { ok: false, reason: 'not_found' };
        if (!existing) {
          await vfs.mkdir(safePath, { recursive: false });
        } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
          await vfs.unlink(safePath);
          if (isStale()) return { ok: false, reason: 'not_found' };
          await vfs.mkdir(safePath, { recursive: false });
        }
      }

      // 4. 第三阶段：精确恢复普通文件（字节 + mode + mtimeMs）与符号链接
      const leafPaths = [...entries.entries()]
        .filter(([, entry]) => entry.pre.kind === 'file' || entry.pre.kind === 'symlink')
        .map(([path]) => path)
        .sort(comparePaths);

      for (const leafPath of leafPaths) {
        if (isStale()) return { ok: false, reason: 'not_found' };
        const safePath = assertSafeUndoPath(leafPath);
        const entry = entries.get(leafPath)!;
        if (!(await ensureRealDirAncestors(parentDir(safePath), force, isStale))) {
          return { ok: false, reason: 'not_found' };
        }
        if (isStale()) return { ok: false, reason: 'not_found' };
        if (entry.pre.kind === 'file') {
          await vfs.writeFile(safePath, entry.pre.bytes, {
            mode: entry.pre.mode,
            mtimeMs: entry.pre.mtimeMs,
          });
        } else if (entry.pre.kind === 'symlink') {
          assertSymlinkTargetWithinWorkspace(entry.pre.target, safePath, workspaceRoot);
          await vfs.symlink(entry.pre.target, safePath);
        }
      }

      if (isStale()) {
        return { ok: false, reason: 'not_found' };
      }

      checkpoints.delete(checkpointId);
      totalSnapshotBytes = Math.max(0, totalSnapshotBytes - checkpoint.snapshotBytes);
      checkpoint.entries.clear();
      recordUndoneId(checkpointId);

      return { ok: true, restored };
    } catch (error) {
      // 并发 clear()/dispose()/session_delete 拆掉工作区导致底层 VFS 抛出 ENOENT/ENOTDIR 时，
      // 统一收敛为 not_found，避免把已失效会话的底层文件错误冒泡到前端。
      if (isStale()) {
        return { ok: false, reason: 'not_found' };
      }
      throw error;
    }
  }

  function undoCheckpoint(
    checkpointId: string,
    options?: ShellUndoOptions,
  ): Promise<ShellUndoResult> {
    const run = undoQueue.then(() => undoCheckpointInternal(checkpointId, options));
    undoQueue = run.catch(() => undefined);
    return run;
  }

  function clear(): void {
    storeGeneration += 1;
    checkpoints.clear();
    undoneIds.clear();
    totalSnapshotBytes = 0;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clear();
  }

  return {
    sessionId,
    workspaceRoot,
    beginRecording,
    undoCheckpoint,
    getCheckpointCount: () => checkpoints.size,
    getTotalSnapshotBytes: () => totalSnapshotBytes,
    clear,
    dispose,
  };
}

// ─── 公开 API ───

export {
  DEFAULT_MAX_UNDO_BYTES,
  DEFAULT_MAX_UNDO_CHECKPOINTS,
  createShellUndoStore,
};
