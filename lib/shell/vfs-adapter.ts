// 虚拟 Shell 受限文件系统适配器：实现 `just-bash/browser` 的完整 `IFileSystem` 契约，
// 底层桥接持久化 `cebian-vfs`（IndexedDB）与有界内存 `/tmp`（InMemoryFs）。
//
// 硬安全不变量：
// 1. 仅允许访问当前会话工作区 `/workspaces/<sessionId>` 与独立内存 `/tmp`（默认 16 MB 硬上限）；
// 2. 拒绝 `NUL` 字节、原型链污染段、`..` 越界穿越、跨会话目录、受保护 `~/.cebian/*` 以及逐级 `lstat`/`readlink` 符号链接逃逸；
// 3. `readonly` 模式下所有 11 个写/删/改方法一律记录结构化 `securityViolation` 并抛出 `EACCES`；
// 4. 全新会话工作区尚未落盘时，只读探测将其虚拟化为空目录，绝不向 IndexedDB 产生写副作用；
// 5. 写操作严格对齐 POSIX：父目录不存在时抛 `ENOENT`（不复用 `vfs.writeFile` 的自动建父目录行为）。

import {
  InMemoryFs,
  type BufferEncoding,
  type CpOptions,
  type CreateExclusiveOptions,
  type FileContent,
  type FsStat,
  type IFileSystem,
  type MkdirOptions,
  type RmOptions,
} from 'just-bash/browser';
import { vfs } from '@/lib/persistence/vfs';
import {
  WORKSPACES_ROOT,
  escapesRootViaDotDot,
  hasForbiddenPathSegment,
  isProtectedCebianPath,
  isSystemVfsPath,
  isWithinPath,
  normalizePath,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import { assertNever, base64ToBytes, bytesToBase64, isValidSessionId } from '@/lib/utils';
import type {
  ShellAccessMode,
  ShellBeforeWorkspaceWriteHook,
  ShellFsScope,
  ShellSecurityViolation,
  ShellSecurityViolationCode,
  ShellWorkspaceMutationEvent,
} from './types';

type ReadFileArg = Parameters<IFileSystem['readFile']>[1];
type WriteFileArg = Parameters<IFileSystem['writeFile']>[2];
type DirentEntry = Awaited<ReturnType<NonNullable<IFileSystem['readdirWithFileTypes']>>>[number];
type VfsStats = Awaited<ReturnType<typeof vfs.lstat>>;

interface ShellVfsAdapterOptions {
  /** 当前会话 ID（必须为合法 UUID，锁定唯一允许访问的 `/workspaces/<sessionId>` 根目录）。 */
  sessionId: string;
  /** 访问模式：`readonly` 强制硬锁所有变更操作；`readwrite` 允许写入当前会话工作区与内存 `/tmp`。 */
  mode: ShellAccessMode;
  /** 文件系统作用域：默认 `workspace`；`global` 允许访问整个 VFS（系统初始目录本身不可删除 / 改名）。 */
  scope?: ShellFsScope;
  /** 内存 `/tmp` 保留字节总上限，默认 16 MB。 */
  tmpMaxBytes?: number;
  /** 可选外部共享的会话级 `/tmp` 内存存储；未传时由适配器独立创建。 */
  tmpFs?: InMemoryFs;
  /** 写时复制（CoW）撤销检查点使用的写前钩子，仅在持久化工作区变更前触发。 */
  onBeforeWorkspaceWrite?: ShellBeforeWorkspaceWriteHook;
}

type PathAccessKind = 'read' | 'write' | 'stat' | 'readdir';

type StandardTarget =
  | { kind: 'workspace'; absPath: string }
  | { kind: 'tmp'; absPath: string }
  | { kind: 'devNull' };

type ResolvedTarget =
  | StandardTarget
  | { kind: 'ancestor'; absPath: typeof WORKSPACES_ROOT }
  | { kind: 'benignProbe'; absPath: string }
  | { kind: 'benignDevFdProbe'; absPath: string };

interface WorkspaceWalkResult {
  resolvedPath: string;
  rootExists: boolean;
  leafStat: VfsStats | null;
  missingParent?: string;
}

const DEFAULT_TMP_MAX_BYTES = 16 * 1024 * 1024;
const TMP_ROOT = '/tmp';
const DEV_NULL = '/dev/null';
const BENIGN_DEV_FD_PROBE_RE = /^\/dev\/fd\/(?:[1-5][0-9]|6[0-3])$/;
const MAX_SYMLINK_HOPS = 40;
const MAX_TREE_DEPTH = 128;
const VIRTUAL_EPOCH = new Date(0);
const ENCODE_CHUNK_SIZE = 0x8000;

/**
 * `rg` 默认会从 `cwd` 逐级向上寻找 `.gitignore` / `.rgignore` / `.ignore` 直到 `/`。
 * 对这 6 个祖先探测路径直接返回合成 `ENOENT`（不触碰 IndexedDB、不记安全违例），避免 `rg` 正常检索误报越界。
 */
const BENIGN_ANCESTOR_IGNORE_FILES: ReadonlySet<string> = new Set([
  '/.gitignore',
  '/.rgignore',
  '/.ignore',
  `${WORKSPACES_ROOT}/.gitignore`,
  `${WORKSPACES_ROOT}/.rgignore`,
  `${WORKSPACES_ROOT}/.ignore`,
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** 拼接目录与子项名，兼容全局作用域的根目录 `/`（避免产生 `//x`）。 */
function joinPath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

function fsError(code: string, operation: string, targetPath: string, detail: string): Error & { code: string } {
  return Object.assign(new Error(`${code}: ${detail}, ${operation} '${targetPath}'`), { code });
}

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

function isEloop(error: unknown): boolean {
  return errorCodeOf(error) === 'ELOOP';
}

function parentDir(absPath: string): string {
  const idx = absPath.lastIndexOf('/');
  return idx <= 0 ? '/' : absPath.slice(0, idx);
}

function extractEncoding(options?: ReadFileArg | WriteFileArg): BufferEncoding | undefined {
  if (options == null) return undefined;
  if (typeof options === 'string') return options;
  return options.encoding ?? undefined;
}

function encodeContentToBytes(content: FileContent, encoding?: BufferEncoding): Uint8Array {
  if (content instanceof Uint8Array) return content;
  switch (encoding) {
    case 'base64':
      return base64ToBytes(content);
    case 'hex': {
      const length = Math.floor(content.length / 2);
      const out = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        out[i] = Number.parseInt(content.slice(i * 2, i * 2 + 2), 16) & 0xff;
      }
      return out;
    }
    case 'binary':
    case 'latin1': {
      const out = new Uint8Array(content.length);
      for (let i = 0; i < content.length; i++) {
        out[i] = content.charCodeAt(i) & 0xff;
      }
      return out;
    }
    case 'ascii': {
      const out = new Uint8Array(content.length);
      for (let i = 0; i < content.length; i++) {
        out[i] = content.charCodeAt(i) & 0x7f;
      }
      return out;
    }
    default:
      return textEncoder.encode(content);
  }
}

function decodeBytesToString(bytes: Uint8Array, encoding?: BufferEncoding): string {
  switch (encoding) {
    case 'base64':
      return bytesToBase64(bytes);
    case 'hex': {
      let out = '';
      for (let i = 0; i < bytes.length; i++) {
        out += bytes[i].toString(16).padStart(2, '0');
      }
      return out;
    }
    case 'binary':
    case 'latin1': {
      let out = '';
      for (let i = 0; i < bytes.length; i += ENCODE_CHUNK_SIZE) {
        out += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + ENCODE_CHUNK_SIZE)));
      }
      return out;
    }
    case 'ascii': {
      let out = '';
      for (let i = 0; i < bytes.length; i += ENCODE_CHUNK_SIZE) {
        const chunk = bytes.subarray(i, i + ENCODE_CHUNK_SIZE);
        const chars = new Array<number>(chunk.length);
        for (let j = 0; j < chunk.length; j++) chars[j] = chunk[j] & 0x7f;
        out += String.fromCharCode.apply(null, chars);
      }
      return out;
    }
    default:
      return textDecoder.decode(bytes);
  }
}

function depthWithinRoot(absPath: string, root: string): number {
  if (!absPath || absPath === root) return 0;
  if (!absPath.startsWith(`${root}/`)) return 0;
  return absPath.slice(root.length + 1).split('/').filter(Boolean).length;
}

/**
 * 检查符号链接目标中是否在任意普通路径段之后再出现 `..`（例如 `up2/../../etc` 或 `a/../b`）。
 * 仅允许前导 `..`（作用于已逐级校验过的真实父目录），避免借助中间符号链接绕过词法边界检查。
 */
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

function isBenignBinProbe(absPath: string): boolean {
  return absPath === '/bin'
    || absPath === '/usr/bin'
    || /^\/(?:usr\/)?bin\/[^/]+$/.test(absPath);
}

function isBenignDevFdProbe(absPath: string): boolean {
  return BENIGN_DEV_FD_PROBE_RE.test(absPath);
}

/** 创建挂载好 `/tmp` 根目录且受总字节上限约束的纯内存文件系统。 */
function createShellTmpFs(maxTotalBytes: number = DEFAULT_TMP_MAX_BYTES): InMemoryFs {
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes <= 0) {
    throw new RangeError(`tmpMaxBytes must be a positive safe integer, got: ${maxTotalBytes}`);
  }
  const fs = new InMemoryFs(undefined, { maxTotalBytes });
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs;
}

function migrateSubtreeMap<T>(map: Map<string, T>, srcPath: string, destPath: string): void {
  const destPrefix = `${destPath}/`;
  for (const key of [...map.keys()]) {
    if (key === destPath || key.startsWith(destPrefix)) {
      map.delete(key);
    }
  }
  const srcPrefix = `${srcPath}/`;
  const migrated: Array<[string, T]> = [];
  for (const [key, value] of [...map.entries()]) {
    if (key === srcPath) {
      map.delete(key);
      migrated.push([destPath, value]);
    } else if (key.startsWith(srcPrefix)) {
      map.delete(key);
      migrated.push([`${destPath}${key.slice(srcPath.length)}`, value]);
    }
  }
  for (const [key, value] of migrated) {
    map.set(key, value);
  }
}

/**
 * 面向 `just-bash/browser` 的受限 VFS 适配器。
 *
 * 将当前会话工作区（`/workspaces/<sessionId>`）映射到持久化 IndexedDB VFS，
 * 将 `/tmp` 挂载到有界纯内存 `InMemoryFs`，并在所有入口强制执行路径边界与只读硬锁。
 */
class ShellVfsAdapter implements IFileSystem {
  readonly sessionId: string;
  /** 沙箱挂载根：`workspace` 作用域为会话工作区，`global` 作用域为 VFS 根 `/`。 */
  readonly workspaceRoot: string;
  readonly mode: ShellAccessMode;
  readonly scope: ShellFsScope;

  private readonly tmpMaxBytes: number;
  private readonly onBeforeWorkspaceWrite?: ShellBeforeWorkspaceWriteHook;
  private readonly writtenWorkspacePaths = new Set<string>();
  private readonly dirModes = new Map<string, number>();
  private readonly dirMtimes = new Map<string, Date>();
  private tmpFs: InMemoryFs;
  private violation: ShellSecurityViolation | null = null;
  private devFdProbed = false;
  private disposed = false;

  constructor(options: ShellVfsAdapterOptions) {
    if (!isValidSessionId(options.sessionId)) {
      throw new Error(`Invalid sessionId for ShellVfsAdapter: ${options.sessionId}`);
    }
    const tmpMaxBytes = options.tmpMaxBytes ?? DEFAULT_TMP_MAX_BYTES;
    if (!Number.isSafeInteger(tmpMaxBytes) || tmpMaxBytes <= 0) {
      throw new RangeError(`tmpMaxBytes must be a positive safe integer, got: ${tmpMaxBytes}`);
    }
    this.sessionId = options.sessionId;
    this.scope = options.scope ?? 'workspace';
    this.workspaceRoot = this.scope === 'global' ? '/' : workspaceRootForSession(options.sessionId);
    this.mode = options.mode;
    this.tmpMaxBytes = tmpMaxBytes;
    this.onBeforeWorkspaceWrite = options.onBeforeWorkspaceWrite;
    if (options.tmpFs) {
      options.tmpFs.mkdirSync(TMP_ROOT, { recursive: true });
      this.tmpFs = options.tmpFs;
    } else {
      this.tmpFs = createShellTmpFs(tmpMaxBytes);
    }
  }

  /** 返回本次运行期间首次触发的安全违例（未发生违例时为 `null`）。 */
  get securityViolation(): ShellSecurityViolation | null {
    return this.violation;
  }

  /** 返回 `readwrite` 模式下写入/保留在当前会话工作区内的路径快照。 */
  getWrittenWorkspacePaths(): string[] {
    return [...this.writtenWorkspacePaths];
  }

  /** 清空内存 `/tmp` 并重置配额计数（不影响持久化工作区文件）。 */
  resetTmp(): void {
    this.assertNotDisposed('resetTmp', TMP_ROOT);
    this.tmpFs = createShellTmpFs(this.tmpMaxBytes);
  }

  /** 释放适配器持有的内存 `/tmp` 与临时状态；销毁后拒绝所有后续文件操作。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.tmpFs = new InMemoryFs(undefined, { maxTotalBytes: 0 });
    this.writtenWorkspacePaths.clear();
    this.dirModes.clear();
    this.dirMtimes.clear();
  }

  // ─── IFileSystem 同步辅助方法 ───

  resolvePath(base: string, targetPath: string): string {
    if (!targetPath) return base || '/';
    const isAbs = targetPath.startsWith('/') || targetPath === '~' || targetPath.startsWith('~/');
    const rawCombined = isAbs
      ? targetPath
      : (base === '/' ? `/${targetPath}` : `${base}/${targetPath}`);
    if (rawCombined.includes('\0') || targetPath.startsWith('~\\')) {
      return rawCombined;
    }
    const candidate = normalizePath(rawCombined);
    if (this.shouldPreserveRawEscape(rawCombined, candidate)) {
      return rawCombined;
    }
    return candidate;
  }

  getAllPaths(): string[] {
    if (this.disposed) return [];
    const paths = new Set<string>([this.workspaceRoot]);
    for (const p of this.tmpFs.getAllPaths()) {
      if (p === TMP_ROOT || p.startsWith(`${TMP_ROOT}/`)) {
        paths.add(p);
      }
    }
    return [...paths].sort();
  }

  // ─── IFileSystem 读 / 探测方法 ───

  async readFile(path: string, options?: ReadFileArg): Promise<string> {
    const bytes = await this.readFileBuffer(path);
    return decodeBytesToString(bytes, extractEncoding(options));
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    const target = this.resolveProbeTarget(path, 'open', 'read');
    if (target.kind === 'benignProbe') {
      throw fsError('ENOENT', 'open', path, 'no such file or directory');
    }
    if (target.kind === 'devNull') {
      return new Uint8Array(0);
    }
    if (target.kind === 'tmp') {
      const resolved = await this.resolveTmpPath(target.absPath, 'open', true);
      return this.tmpFs.readFileBuffer(resolved);
    }
    const walked = await this.walkWorkspacePath(target.absPath, {
      operation: 'open',
      followFinal: true,
      requireExists: true,
    });
    if (!walked.rootExists || walked.resolvedPath === this.workspaceRoot || walked.leafStat?.isDirectory()) {
      throw fsError('EISDIR', 'read', path, 'illegal operation on a directory');
    }
    const raw = await vfs.readFile(walked.resolvedPath);
    return raw instanceof Uint8Array ? raw : textEncoder.encode(String(raw));
  }

  async exists(path: string): Promise<boolean> {
    const target = this.resolveProbeTarget(path, 'exists', 'stat');
    if (target.kind === 'benignProbe') return false;
    if (target.kind === 'devNull') return true;
    if (target.kind === 'tmp') {
      try {
        const resolved = await this.resolveTmpPath(target.absPath, 'exists', true);
        return await this.tmpFs.exists(resolved);
      } catch (error) {
        if (errorCodeOf(error) === 'EACCES') throw error;
        return false;
      }
    }
    try {
      const walked = await this.walkWorkspacePath(target.absPath, {
        operation: 'exists',
        followFinal: true,
        requireExists: true,
      });
      return !walked.rootExists ? walked.resolvedPath === this.workspaceRoot : walked.leafStat !== null;
    } catch (error) {
      if (isEnoent(error) || isEnotdir(error) || isEloop(error)) return false;
      throw error;
    }
  }

  async stat(path: string): Promise<FsStat> {
    return this.statImpl(path, 'stat', true);
  }

  async lstat(path: string): Promise<FsStat> {
    return this.statImpl(path, 'lstat', false);
  }

  async readdir(path: string): Promise<string[]> {
    const dir = await this.resolveDirForScan(path);
    if (dir.kind === 'tmp') {
      return this.tmpFs.readdir(dir.resolvedPath);
    }
    return dir.names;
  }

  async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
    const dir = await this.resolveDirForScan(path);
    if (dir.kind === 'tmp') {
      return this.tmpFs.readdirWithFileTypes(dir.resolvedPath);
    }
    const entries: DirentEntry[] = [];
    for (const name of dir.names) {
      try {
        const childStat = await vfs.lstat(joinPath(dir.resolvedPath, name));
        entries.push({
          name,
          isFile: childStat.isFile(),
          isDirectory: childStat.isDirectory(),
          isSymbolicLink: childStat.isSymbolicLink(),
        });
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
    }
    return entries;
  }

  async readlink(path: string): Promise<string> {
    const target = this.resolveStandardTarget(path, 'readlink', 'read');
    if (target.kind === 'devNull') {
      throw fsError('EINVAL', 'readlink', path, 'invalid argument');
    }
    if (target.kind === 'tmp') {
      const linkAbs = await this.resolveTmpPath(target.absPath, 'readlink', false);
      const linkTarget = await this.tmpFs.readlink(linkAbs);
      this.assertSymlinkTargetWithinRoot(linkTarget, parentDir(linkAbs), TMP_ROOT, 'readlink', path);
      return linkTarget;
    }
    const walked = await this.walkWorkspacePath(target.absPath, {
      operation: 'readlink',
      followFinal: false,
      requireExists: true,
    });
    if (!walked.rootExists || !walked.leafStat?.isSymbolicLink()) {
      throw fsError('EINVAL', 'readlink', path, 'invalid argument');
    }
    const linkTarget = await vfs.readlink(walked.resolvedPath);
    this.assertSymlinkTargetWithinRoot(
      linkTarget,
      parentDir(walked.resolvedPath),
      this.workspaceRoot,
      'readlink',
      path,
    );
    return linkTarget;
  }

  async realpath(path: string): Promise<string> {
    const target = this.resolveStandardTarget(path, 'realpath', 'stat');
    if (target.kind === 'devNull') return DEV_NULL;
    if (target.kind === 'tmp') {
      return this.resolveTmpPath(target.absPath, 'realpath', true);
    }
    const walked = await this.walkWorkspacePath(target.absPath, {
      operation: 'realpath',
      followFinal: true,
      requireExists: true,
    });
    return walked.resolvedPath;
  }

  // ─── IFileSystem 变更方法（全部受 readonly 硬锁约束） ───

  async writeFile(path: string, content: FileContent, options?: WriteFileArg): Promise<void> {
    const target = this.resolveWriteOrDevNullTarget(path, 'writeFile');
    if (target.kind === 'devNull') return;
    const encoding = extractEncoding(options);
    if (target.kind === 'tmp') {
      if (target.absPath === TMP_ROOT) {
        throw fsError('EISDIR', 'open', path, 'illegal operation on a directory');
      }
      const writePath = await this.resolveTmpWritePath(target.absPath, 'open');
      await this.tmpFs.writeFile(writePath, content, options);
      return;
    }

    const walked = await this.walkWorkspacePath(target.absPath, {
      operation: 'open',
      followFinal: true,
      requireExists: false,
    });
    if (walked.resolvedPath === this.workspaceRoot || walked.leafStat?.isDirectory()) {
      throw fsError('EISDIR', 'open', path, 'illegal operation on a directory');
    }
    if (walked.missingParent || (!walked.rootExists && parentDir(walked.resolvedPath) !== this.workspaceRoot)) {
      throw fsError('ENOENT', 'open', path, 'no such file or directory');
    }

    const bytes = encodeContentToBytes(content, encoding);
    await this.notifyBeforeWorkspaceWrite({ kind: 'write', path: walked.resolvedPath });
    if (!walked.rootExists) {
      await vfs.mkdir(this.workspaceRoot, { recursive: true });
    }
    await vfs.writeFile(walked.resolvedPath, bytes);
    this.trackWrittenWorkspacePath(walked.resolvedPath);
  }

  async appendFile(path: string, content: FileContent, options?: WriteFileArg): Promise<void> {
    const target = this.resolveWriteOrDevNullTarget(path, 'appendFile');
    if (target.kind === 'devNull') return;
    const encoding = extractEncoding(options);
    if (target.kind === 'tmp') {
      if (target.absPath === TMP_ROOT) {
        throw fsError('EISDIR', 'open', path, 'illegal operation on a directory');
      }
      const writePath = await this.resolveTmpWritePath(target.absPath, 'open');
      await this.tmpFs.appendFile(writePath, content, options);
      return;
    }

    const walked = await this.walkWorkspacePath(target.absPath, {
      operation: 'open',
      followFinal: true,
      requireExists: false,
    });
    if (walked.resolvedPath === this.workspaceRoot || walked.leafStat?.isDirectory()) {
      throw fsError('EISDIR', 'open', path, 'illegal operation on a directory');
    }
    if (walked.missingParent || (!walked.rootExists && parentDir(walked.resolvedPath) !== this.workspaceRoot)) {
      throw fsError('ENOENT', 'open', path, 'no such file or directory');
    }

    const appendBytes = encodeContentToBytes(content, encoding);
    let existingBytes: Uint8Array;
    if (walked.leafStat) {
      const raw = await vfs.readFile(walked.resolvedPath);
      existingBytes = raw instanceof Uint8Array ? raw : textEncoder.encode(String(raw));
    } else {
      existingBytes = new Uint8Array(0);
    }
    const combined = new Uint8Array(existingBytes.byteLength + appendBytes.byteLength);
    combined.set(existingBytes, 0);
    combined.set(appendBytes, existingBytes.byteLength);

    await this.notifyBeforeWorkspaceWrite({ kind: 'append', path: walked.resolvedPath });
    if (!walked.rootExists) {
      await vfs.mkdir(this.workspaceRoot, { recursive: true });
    }
    await vfs.writeFile(walked.resolvedPath, combined);
    this.trackWrittenWorkspacePath(walked.resolvedPath);
  }

  async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    const target = this.resolveWriteTarget(path, 'mkdir');
    const recursive = options?.recursive === true;
    if (target.kind === 'tmp') {
      if (target.absPath === TMP_ROOT) {
        if (recursive) return;
        throw fsError('EEXIST', 'mkdir', path, 'directory already exists');
      }
      const walked = await this.walkTmpPath(target.absPath, {
        operation: 'mkdir',
        followFinal: false,
        requireExists: false,
      });
      if (walked.leafStat) {
        if (walked.leafStat.isDirectory && recursive) return;
        if (walked.leafStat.isSymbolicLink && recursive) {
          try {
            const followed = await this.walkTmpPath(walked.resolvedPath, {
              operation: 'mkdir',
              followFinal: true,
              requireExists: true,
            });
            if (followed.leafStat?.isDirectory) return;
          } catch (error) {
            if (!isEnoent(error) && !isEnotdir(error)) throw error;
          }
        }
        throw fsError('EEXIST', 'mkdir', path, 'file already exists');
      }
      if (!recursive && walked.missingParent) {
        throw fsError('ENOENT', 'mkdir', path, 'no such file or directory');
      }
      await this.tmpFs.mkdir(walked.resolvedPath, options);
      return;
    }

    const walked = await this.walkWorkspacePath(target.absPath, {
      operation: 'mkdir',
      followFinal: false,
      requireExists: false,
    });
    if (walked.resolvedPath === this.workspaceRoot) {
      if (!recursive) {
        throw fsError('EEXIST', 'mkdir', path, 'directory already exists');
      }
      if (!walked.rootExists) {
        await this.notifyBeforeWorkspaceWrite({ kind: 'mkdir', path: this.workspaceRoot });
        await vfs.mkdir(this.workspaceRoot, { recursive: true });
      }
      return;
    }
    if (walked.leafStat) {
      if (walked.leafStat.isDirectory() && recursive) return;
      if (walked.leafStat.isSymbolicLink() && recursive) {
        try {
          const followed = await this.walkWorkspacePath(walked.resolvedPath, {
            operation: 'mkdir',
            followFinal: true,
            requireExists: true,
          });
          if (followed.leafStat?.isDirectory()) return;
        } catch (error) {
          if (!isEnoent(error) && !isEnotdir(error)) throw error;
        }
      }
      throw fsError('EEXIST', 'mkdir', path, 'file already exists');
    }
    if (!recursive && (walked.missingParent || (!walked.rootExists && parentDir(walked.resolvedPath) !== this.workspaceRoot))) {
      throw fsError('ENOENT', 'mkdir', path, 'no such file or directory');
    }

    await this.notifyBeforeWorkspaceWrite({ kind: 'mkdir', path: walked.resolvedPath });
    if (recursive) {
      await vfs.mkdir(walked.resolvedPath, { recursive: true });
    } else {
      if (!walked.rootExists) {
        await vfs.mkdir(this.workspaceRoot, { recursive: true });
      }
      await vfs.mkdir(walked.resolvedPath, { recursive: false });
    }
    this.trackWrittenWorkspacePath(walked.resolvedPath);
  }

  async createExclusive(path: string, options: CreateExclusiveOptions): Promise<void> {
    const op = options.directory ? 'mkdir' : 'open';
    const target = this.resolveWriteTarget(path, 'createExclusive');
    if (target.kind === 'tmp') {
      if (target.absPath === TMP_ROOT) {
        throw fsError('EEXIST', op, path, 'file already exists');
      }
      const parentReal = await this.assertTmpParentDirectory(target.absPath, op);
      const leaf = target.absPath.slice(target.absPath.lastIndexOf('/') + 1);
      await this.tmpFs.createExclusive(`${parentReal === '/' ? '' : parentReal}/${leaf}`, options);
      return;
    }

    const walked = await this.walkWorkspacePath(target.absPath, {
      operation: op,
      followFinal: false,
      requireExists: false,
    });
    if (walked.resolvedPath === this.workspaceRoot || walked.leafStat) {
      throw fsError('EEXIST', op, path, 'file already exists');
    }
    if (walked.missingParent || (!walked.rootExists && parentDir(walked.resolvedPath) !== this.workspaceRoot)) {
      throw fsError('ENOENT', op, path, 'no such file or directory');
    }

    await this.notifyBeforeWorkspaceWrite({
      kind: options.directory ? 'mkdir' : 'write',
      path: walked.resolvedPath,
    });
    if (!walked.rootExists) {
      await vfs.mkdir(this.workspaceRoot, { recursive: true });
    }

    const assertAbsent = async (): Promise<void> => {
      try {
        await vfs.lstat(walked.resolvedPath);
        throw fsError('EEXIST', op, path, 'file already exists');
      } catch (error) {
        if (isEnoent(error)) return;
        throw error;
      }
    };

    if (options.directory) {
      await vfs.mkdir(walked.resolvedPath, { mode: options.mode }, assertAbsent);
    } else {
      await vfs.writeFile(walked.resolvedPath, new Uint8Array(0), { mode: options.mode }, assertAbsent);
    }
    this.trackWrittenWorkspacePath(walked.resolvedPath);
  }

  async rm(path: string, options?: RmOptions): Promise<void> {
    const target = this.resolveWriteTarget(path, 'rm');
    this.assertNotSystemPath(target.absPath, 'rm', path);
    if (target.absPath === this.workspaceRoot || target.absPath === TMP_ROOT) {
      this.recordAndThrow('path-escape', 'rm', path, 'cannot remove sandbox mount root');
    }
    if (target.kind === 'tmp') {
      const resolved = await this.resolveTmpIntermediate(target.absPath, 'rm');
      await this.tmpFs.rm(resolved, options);
      return;
    }

    const walked = await this.walkWorkspacePath(target.absPath, {
      operation: 'rm',
      followFinal: false,
      requireExists: false,
    });
    if (!walked.rootExists || walked.missingParent || !walked.leafStat) {
      if (options?.force) return;
      throw fsError('ENOENT', 'rm', path, 'no such file or directory');
    }
    if (walked.leafStat.isDirectory() && !options?.recursive) {
      const children = await vfs.readdir(walked.resolvedPath);
      if (children.length > 0) {
        throw fsError('ENOTEMPTY', 'rm', path, 'directory not empty');
      }
    }

    await this.notifyBeforeWorkspaceWrite({ kind: 'delete', path: walked.resolvedPath });
    await this.removeWorkspaceEntrySafely(walked.resolvedPath, walked.leafStat);
    this.forgetWrittenSubtree(walked.resolvedPath);
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    await this.cpInternal(src, dest, options, 0);
  }

  private async cpInternal(
    src: string,
    dest: string,
    options: CpOptions | undefined,
    depth: number,
    skipSubtreePreflight = false,
  ): Promise<void> {
    if (depth > MAX_TREE_DEPTH) {
      throw fsError('ELOOP', 'cp', dest, 'copy recursion depth exceeded');
    }
    const srcTarget = this.resolveStandardTarget(src, 'cp', 'read');
    const destTarget = this.resolveWriteTarget(dest, 'cp');
    if (srcTarget.kind === 'devNull') {
      await this.writeFile(destTarget.absPath, new Uint8Array(0));
      return;
    }

    const srcAbs = srcTarget.absPath;
    const destNorm = destTarget.absPath;
    // 使用 lstat 与 InMemoryFs.cp 保持一致：原样复制符号链接而非解引用递归，
    // 既避免目录内自指向符号链接（如 `loop -> .`）死循环，也能保留工作区内合法断链并校验目标边界。
    const srcLstat = await this.lstat(srcAbs);
    if (srcLstat.isSymbolicLink) {
      if (destNorm === this.workspaceRoot || destNorm === TMP_ROOT) {
        throw fsError('EISDIR', 'cp', dest, 'illegal operation on a directory');
      }
      const { parentReal: destParentReal, physicalPath: destPhysical } =
        await this.resolveDestParentPhysical(destNorm, 'cp', dest);
      const srcParentReal = await this.realpath(parentDir(srcAbs));
      const srcLeaf = srcAbs.slice(srcAbs.lastIndexOf('/') + 1);
      const srcPhysical = `${srcParentReal === '/' ? '' : srcParentReal}/${srcLeaf}`;

      const linkTarget = await this.readlink(srcPhysical);
      const destAllowedRoot = destTarget.kind === 'tmp' ? TMP_ROOT : this.workspaceRoot;
      // 先针对已解析的物理目标父目录完成越界校验，再决定是否 no-op 或删除既有目标条目。
      this.assertSymlinkTargetWithinRoot(linkTarget, destParentReal, destAllowedRoot, 'cp', dest);
      if (srcPhysical === destPhysical) return;

      let existingDest: FsStat | null = null;
      try {
        existingDest = await this.lstat(destPhysical);
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
      if (existingDest) {
        if (existingDest.isDirectory) {
          throw fsError('EISDIR', 'cp', dest, 'illegal operation on a directory');
        }
        if (destTarget.kind === 'workspace') {
          await this.replaceWorkspaceFileOrSymlink(destPhysical, { kind: 'symlink', linkTarget });
          return;
        }
        await this.rm(destPhysical);
      }
      await this.symlink(linkTarget, destPhysical);
      return;
    }

    if (srcLstat.isDirectory) {
      if (!options?.recursive) {
        throw fsError('EISDIR', 'cp', src, 'is a directory');
      }
      const srcReal = await this.realpath(srcAbs);
      // 目标父目录必须先存在（POSIX cp 语义），并通过物理路径防止经由符号链接将目录复制到自身内部。
      const destPhysical = (destNorm === this.workspaceRoot || destNorm === TMP_ROOT)
        ? destNorm
        : (await this.resolveDestParentPhysical(destNorm, 'cp', dest)).physicalPath;
      if (isWithinPath(destPhysical, srcReal)) {
        throw fsError('EINVAL', 'cp', dest, `cannot copy '${src}' into itself`);
      }

      let existingDest: FsStat | null = null;
      try {
        existingDest = await this.lstat(destPhysical);
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
      let destDirReal = destPhysical;
      if (existingDest) {
        const resolvedDestStat = await this.stat(destPhysical);
        if (!resolvedDestStat.isDirectory) {
          throw fsError('ENOTDIR', 'cp', dest, 'not a directory');
        }
        destDirReal = await this.realpath(destPhysical);
        if (isWithinPath(destDirReal, srcReal)) {
          throw fsError('EINVAL', 'cp', dest, `cannot copy '${src}' into itself`);
        }
      }

      // 在 mkdir / 复制子项 / 触发写前钩子之前，先对整棵待复制目录做符号链接边界预检，避免部分写入后再报 EACCES。
      if (!skipSubtreePreflight) {
        const destAllowedRoot = destTarget.kind === 'tmp' ? TMP_ROOT : this.workspaceRoot;
        await this.assertSubtreeSymlinksSafe(
          srcTarget.kind,
          srcReal,
          destDirReal,
          destAllowedRoot,
          'cp',
          dest,
          0,
          existingDest !== null,
        );
      }

      if (!existingDest) {
        await this.mkdir(destPhysical);
      }

      const entries = await this.readdir(srcReal);
      for (const name of entries) {
        await this.cpInternal(
          joinPath(srcReal, name),
          joinPath(destDirReal, name),
          { recursive: true },
          depth + 1,
          true,
        );
      }
      return;
    }

    const bytes = await this.readFileBuffer(srcAbs);
    await this.writeFile(destNorm, bytes);
  }

  async mv(src: string, dest: string): Promise<void> {
    const srcTarget = this.resolveWriteTarget(src, 'mv');
    const destTarget = this.resolveWriteTarget(dest, 'mv');
    this.assertNotSystemPath(srcTarget.absPath, 'mv', src);
    this.assertNotSystemPath(destTarget.absPath, 'mv', dest);
    if (
      srcTarget.absPath === this.workspaceRoot
      || srcTarget.absPath === TMP_ROOT
      || destTarget.absPath === this.workspaceRoot
      || destTarget.absPath === TMP_ROOT
    ) {
      this.recordAndThrow('path-escape', 'mv', src, 'cannot move sandbox mount root');
    }

    if (srcTarget.kind === 'tmp' && destTarget.kind === 'tmp') {
      const srcResolved = await this.resolveTmpPath(srcTarget.absPath, 'mv', false);
      const destParent = await this.assertTmpParentDirectory(destTarget.absPath, 'mv');
      const destLeaf = destTarget.absPath.slice(destTarget.absPath.lastIndexOf('/') + 1);
      const destResolved = `${destParent === '/' ? '' : destParent}/${destLeaf}`;
      if (srcResolved === destResolved) return;
      if (destResolved.startsWith(`${srcResolved}/`)) {
        throw fsError('EINVAL', 'mv', dest, `cannot move '${src}' into itself`);
      }
      const srcStat = await this.tmpFs.lstat(srcResolved);
      let destStat: FsStat | null = null;
      try {
        destStat = await this.tmpFs.lstat(destResolved);
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
      if (destStat) {
        await this.assertMvDestCompatible(
          srcStat.isDirectory,
          destStat.isDirectory,
          dest,
          () => this.tmpFs.readdir(destResolved),
        );
      }
      if (srcStat.isSymbolicLink) {
        const linkTarget = await this.tmpFs.readlink(srcResolved);
        this.assertSymlinkTargetWithinRoot(linkTarget, parentDir(destResolved), TMP_ROOT, 'mv', dest);
      } else if (srcStat.isDirectory) {
        await this.assertSubtreeSymlinksSafe('tmp', srcResolved, destResolved, TMP_ROOT, 'mv', dest, 0);
      }
      await this.tmpFs.mv(srcResolved, destResolved);
      return;
    }

    if (srcTarget.kind === 'workspace' && destTarget.kind === 'workspace') {
      const srcWalked = await this.walkWorkspacePath(srcTarget.absPath, {
        operation: 'mv',
        followFinal: false,
        requireExists: true,
      });
      if (!srcWalked.rootExists || !srcWalked.leafStat) {
        throw fsError('ENOENT', 'mv', src, 'no such file or directory');
      }
      const destWalked = await this.walkWorkspacePath(destTarget.absPath, {
        operation: 'mv',
        followFinal: false,
        requireExists: false,
      });
      if (destWalked.missingParent) {
        throw fsError('ENOENT', 'mv', dest, 'no such file or directory');
      }
      if (srcWalked.resolvedPath === destWalked.resolvedPath) return;
      // 路径经中间符号链接解析后可能指向系统目录（如 `ln -s /home h; mv h/user x`），按真实路径复核。
      this.assertNotSystemPath(srcWalked.resolvedPath, 'mv', src);
      this.assertNotSystemPath(destWalked.resolvedPath, 'mv', dest);
      if (destWalked.resolvedPath.startsWith(`${srcWalked.resolvedPath}/`)) {
        throw fsError('EINVAL', 'mv', dest, `cannot move '${src}' into itself`);
      }

      if (destWalked.leafStat) {
        await this.assertMvDestCompatible(
          srcWalked.leafStat.isDirectory(),
          destWalked.leafStat.isDirectory(),
          dest,
          () => vfs.readdir(destWalked.resolvedPath),
        );
      }

      // 安全校验必须在触发写前钩子或变更底层 VFS 之前完成：
      // 既校验单个符号链接，也递归校验被移动目录内全部相对符号链接在落到新深度后不会逃出工作区。
      let singleLinkTarget: string | undefined;
      if (srcWalked.leafStat.isSymbolicLink()) {
        singleLinkTarget = await vfs.readlink(srcWalked.resolvedPath);
        this.assertSymlinkTargetWithinRoot(
          singleLinkTarget,
          parentDir(destWalked.resolvedPath),
          this.workspaceRoot,
          'mv',
          dest,
        );
      } else if (srcWalked.leafStat.isDirectory()) {
        await this.assertSubtreeSymlinksSafe(
          'workspace',
          srcWalked.resolvedPath,
          destWalked.resolvedPath,
          this.workspaceRoot,
          'mv',
          dest,
          0,
        );
      }

      await this.notifyBeforeWorkspaceWrite({
        kind: 'move',
        path: destWalked.resolvedPath,
        sourcePath: srcWalked.resolvedPath,
      });

      if (destWalked.leafStat?.isDirectory()) {
        await vfs.rmdir(destWalked.resolvedPath);
      }

      if (singleLinkTarget !== undefined) {
        if (destWalked.leafStat) {
          await vfs.unlink(destWalked.resolvedPath);
        }
        await vfs.symlink(singleLinkTarget, destWalked.resolvedPath);
        await vfs.unlink(srcWalked.resolvedPath);
      } else {
        await vfs.rename(srcWalked.resolvedPath, destWalked.resolvedPath);
      }

      this.renameWrittenSubtree(srcWalked.resolvedPath, destWalked.resolvedPath);
      return;
    }

    // 跨挂载点移动（/tmp <-> workspace）：先解析目标物理路径并校验类型、符号链接与容量，再落盘并删除源。
    const srcAbs = srcTarget.absPath;
    const destAbs = destTarget.absPath;
    const srcLstat = await this.lstat(srcAbs);
    const srcPhysical = srcTarget.kind === 'workspace'
      ? (await this.walkWorkspacePath(srcAbs, { operation: 'mv', followFinal: false, requireExists: true })).resolvedPath
      : await this.resolveTmpPath(srcAbs, 'mv', false);
    const { parentReal: destParentReal, physicalPath: destPhysical } =
      await this.resolveDestParentPhysical(destAbs, 'mv', dest);
    this.assertNotSystemPath(destPhysical, 'mv', dest);

    let destLstat: FsStat | null = null;
    try {
      destLstat = await this.lstat(destPhysical);
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
    if (destLstat) {
      await this.assertMvDestCompatible(
        srcLstat.isDirectory,
        destLstat.isDirectory,
        dest,
        () => this.readdir(destPhysical),
      );
    }

    const destAllowedRoot = destTarget.kind === 'tmp' ? TMP_ROOT : this.workspaceRoot;
    if (srcLstat.isSymbolicLink) {
      const linkTarget = await this.readlink(srcPhysical);
      this.assertSymlinkTargetWithinRoot(linkTarget, destParentReal, destAllowedRoot, 'mv', dest);
      if (destLstat && destTarget.kind === 'workspace') {
        await this.replaceWorkspaceFileOrSymlink(destPhysical, { kind: 'symlink', linkTarget });
      } else {
        if (destLstat) {
          await this.rm(destPhysical);
        }
        await this.symlink(linkTarget, destPhysical);
      }
      await this.rm(srcPhysical);
      return;
    }

    if (srcLstat.isDirectory) {
      await this.assertSubtreeSymlinksSafe(
        srcTarget.kind,
        srcPhysical,
        destPhysical,
        destAllowedRoot,
        'mv',
        dest,
        0,
      );
      if (destTarget.kind === 'tmp') {
        const neededBytes = await this.measureWorkspaceSubtreeBytes(srcPhysical, 0);
        const usedBytes = await this.measureTmpRetainedBytes();
        if (usedBytes + neededBytes > this.tmpMaxBytes) {
          throw fsError('ENOSPC', 'mv', dest, `in-memory filesystem byte limit exceeded (${this.tmpMaxBytes} bytes)`);
        }
      }
      await this.cpInternal(srcPhysical, destPhysical, { recursive: true }, 0, true);
      if (destTarget.kind === 'workspace' && destLstat?.isDirectory) {
        this.dirModes.delete(destPhysical);
        this.dirMtimes.delete(destPhysical);
        this.trackWrittenWorkspacePath(destPhysical);
      }
      await this.rm(srcPhysical, { recursive: true });
      return;
    }

    const bytes = await this.readFileBuffer(srcPhysical);
    if (destTarget.kind === 'tmp') {
      // InMemoryFs.writeFile 按物理路径原子替换条目（含既有目标符号链接）并在改写前校验容量上限，
      // 确保 ENOSPC 时不会提前删除目标符号链接或文件。
      await this.tmpFs.writeFile(destPhysical, bytes);
    } else if (destLstat?.isSymbolicLink) {
      // POSIX rename：用文件覆盖目标符号链接时替换链接本身，而非写穿链接指向的目标文件；
      // 单次触发写前钩子后再 unlink + writeFile，避免钩子抛错时已提前删除原链接。
      await this.replaceWorkspaceFileOrSymlink(destPhysical, { kind: 'write', bytes });
    } else {
      await this.writeFile(destPhysical, bytes);
    }
    await this.rm(srcPhysical);
  }

  async chmod(path: string, mode: number): Promise<void> {
    const target = this.resolveWriteTarget(path, 'chmod');
    this.assertNotSystemPath(target.absPath, 'chmod', path);
    if (target.kind === 'tmp') {
      const resolved = await this.resolveTmpPath(target.absPath, 'chmod', true);
      await this.tmpFs.chmod(resolved, mode);
      return;
    }

    const walked = await this.walkWorkspacePath(target.absPath, {
      operation: 'chmod',
      followFinal: true,
      requireExists: true,
    });
    await this.notifyBeforeWorkspaceWrite({ kind: 'metadata', path: walked.resolvedPath });
    if (!walked.rootExists) {
      await vfs.mkdir(this.workspaceRoot, { recursive: true });
      this.dirModes.set(walked.resolvedPath, mode);
      return;
    }
    if (walked.leafStat?.isFile()) {
      const raw = await vfs.readFile(walked.resolvedPath);
      const bytes = raw instanceof Uint8Array ? raw : textEncoder.encode(String(raw));
      await vfs.writeFile(walked.resolvedPath, bytes, { mode, mtimeMs: walked.leafStat.mtimeMs });
    } else {
      this.dirModes.set(walked.resolvedPath, mode);
    }
  }

  async utimes(path: string, atime: Date, mtime: Date): Promise<void> {
    const target = this.resolveWriteTarget(path, 'utimes');
    if (target.kind === 'tmp') {
      const resolved = await this.resolveTmpPath(target.absPath, 'utimes', true);
      await this.tmpFs.utimes(resolved, atime, mtime);
      return;
    }

    const walked = await this.walkWorkspacePath(target.absPath, {
      operation: 'utimes',
      followFinal: true,
      requireExists: true,
    });
    await this.notifyBeforeWorkspaceWrite({ kind: 'metadata', path: walked.resolvedPath });
    if (!walked.rootExists) {
      await vfs.mkdir(this.workspaceRoot, { recursive: true });
      this.dirMtimes.set(walked.resolvedPath, mtime);
      return;
    }
    if (walked.leafStat?.isFile()) {
      const raw = await vfs.readFile(walked.resolvedPath);
      const bytes = raw instanceof Uint8Array ? raw : textEncoder.encode(String(raw));
      await vfs.writeFile(walked.resolvedPath, bytes, { mode: walked.leafStat.mode, mtimeMs: mtime.getTime() });
    } else {
      this.dirMtimes.set(walked.resolvedPath, mtime);
    }
  }

  async symlink(target: string, linkPath: string): Promise<void> {
    this.assertNotDisposed('symlink', linkPath);
    this.assertSyntacticallySafe(target, 'symlink');
    const linkTarget = this.resolveWriteTarget(linkPath, 'symlink');
    const allowedRoot = linkTarget.kind === 'tmp' ? TMP_ROOT : this.workspaceRoot;

    if (linkTarget.kind === 'tmp') {
      if (linkTarget.absPath === TMP_ROOT) {
        throw fsError('EEXIST', 'symlink', linkPath, 'file already exists');
      }
      const parent = await this.assertTmpParentDirectory(linkTarget.absPath, 'symlink');
      const leaf = linkTarget.absPath.slice(linkTarget.absPath.lastIndexOf('/') + 1);
      const resolvedLink = `${parent === '/' ? '' : parent}/${leaf}`;
      this.assertSymlinkTargetWithinRoot(target, parent, allowedRoot, 'symlink', linkPath);
      await this.tmpFs.symlink(target, resolvedLink);
      return;
    }

    const walked = await this.walkWorkspacePath(linkTarget.absPath, {
      operation: 'symlink',
      followFinal: false,
      requireExists: false,
    });
    if (walked.resolvedPath === this.workspaceRoot || walked.leafStat) {
      throw fsError('EEXIST', 'symlink', linkPath, 'file already exists');
    }
    if (walked.missingParent || (!walked.rootExists && parentDir(walked.resolvedPath) !== this.workspaceRoot)) {
      throw fsError('ENOENT', 'symlink', linkPath, 'no such file or directory');
    }
    this.assertSymlinkTargetWithinRoot(target, parentDir(walked.resolvedPath), allowedRoot, 'symlink', linkPath);

    await this.notifyBeforeWorkspaceWrite({ kind: 'symlink', path: walked.resolvedPath });
    if (!walked.rootExists) {
      await vfs.mkdir(this.workspaceRoot, { recursive: true });
    }
    await vfs.symlink(target, walked.resolvedPath);
    this.trackWrittenWorkspacePath(walked.resolvedPath);
  }

  async link(existingPath: string, newPath: string): Promise<void> {
    const srcTarget = this.resolveStandardTarget(existingPath, 'link', 'read');
    const dstTarget = this.resolveWriteTarget(newPath, 'link');
    if (srcTarget.kind === 'devNull' || srcTarget.kind !== dstTarget.kind) {
      throw fsError('EXDEV', 'link', newPath, 'cross-device link not permitted');
    }
    if (srcTarget.kind === 'tmp') {
      const srcResolved = await this.resolveTmpPath(srcTarget.absPath, 'link', false);
      const dstParent = await this.assertTmpParentDirectory(dstTarget.absPath, 'link');
      const dstLeaf = dstTarget.absPath.slice(dstTarget.absPath.lastIndexOf('/') + 1);
      await this.tmpFs.link(srcResolved, `${dstParent === '/' ? '' : dstParent}/${dstLeaf}`);
      return;
    }

    // 持久化工作区（LightningFS）不支持 POSIX 硬链接：先做完整边界与存在性校验，再明确返回 EPERM。
    const srcWalked = await this.walkWorkspacePath(srcTarget.absPath, {
      operation: 'link',
      followFinal: false,
      requireExists: true,
    });
    if (!srcWalked.rootExists || !srcWalked.leafStat) {
      throw fsError('ENOENT', 'link', existingPath, 'no such file or directory');
    }
    const dstWalked = await this.walkWorkspacePath(dstTarget.absPath, {
      operation: 'link',
      followFinal: false,
      requireExists: false,
    });
    if (dstWalked.missingParent) {
      throw fsError('ENOENT', 'link', newPath, 'no such file or directory');
    }
    if (dstWalked.resolvedPath === this.workspaceRoot || dstWalked.leafStat) {
      throw fsError('EEXIST', 'link', newPath, 'file already exists');
    }
    throw fsError('EPERM', 'link', newPath, 'hard links are not supported in workspace VFS');
  }

  // ─── 内部安全与路径解析辅助 ───

  private assertNotDisposed(operation: string, targetPath: string): void {
    if (this.disposed) {
      throw fsError('EIO', operation, targetPath, 'ShellVfsAdapter has been disposed');
    }
  }

  private assertNotSystemPath(absPath: string, operation: string, rawPath: string): void {
    if (this.scope === 'global' && isSystemVfsPath(absPath)) {
      this.recordAndThrow('system-path', operation, rawPath, 'system directories cannot be removed, renamed or replaced');
    }
  }

  private recordAndThrow(
    code: ShellSecurityViolationCode,
    operation: string,
    targetPath: string,
    message: string,
  ): never {
    if (!this.violation) {
      this.violation = { code, operation, path: targetPath, message };
    }
    throw fsError('EACCES', operation, targetPath, message);
  }

  private assertSyntacticallySafe(rawPath: string, operation: string): void {
    if (rawPath.includes('\0')) {
      this.recordAndThrow('invalid-path', operation, rawPath, 'path contains null byte');
    }
    if (hasForbiddenPathSegment(rawPath)) {
      this.recordAndThrow('invalid-path', operation, rawPath, 'path contains forbidden prototype segment');
    }
  }

  private normalizeInputPath(rawPath: string): string {
    if (rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('/')) {
      return normalizePath(rawPath);
    }
    if (rawPath === '' || rawPath === '.') {
      return this.workspaceRoot;
    }
    return normalizePath(`${this.workspaceRoot}/${rawPath}`);
  }

  private shouldPreserveRawEscape(rawCombined: string, candidate: string): boolean {
    if (!rawCombined.includes('..')) return false;
    if (isWithinPath(candidate, this.workspaceRoot)) {
      return escapesRootViaDotDot(rawCombined, this.workspaceRoot);
    }
    if (isWithinPath(candidate, TMP_ROOT)) {
      return escapesRootViaDotDot(rawCombined, TMP_ROOT);
    }
    if (
      candidate === WORKSPACES_ROOT
      || candidate === DEV_NULL
      || BENIGN_ANCESTOR_IGNORE_FILES.has(candidate)
      || isBenignBinProbe(candidate)
      || isBenignDevFdProbe(candidate)
    ) {
      return true;
    }
    return false;
  }

  private resolveTarget(rawPath: string, operation: string, access: PathAccessKind): ResolvedTarget {
    this.assertNotDisposed(operation, rawPath);
    this.assertSyntacticallySafe(rawPath, operation);

    if (rawPath.startsWith('~\\')) {
      this.recordAndThrow('path-escape', operation, rawPath, 'path escapes sandbox boundary');
    }

    const norm = this.normalizeInputPath(rawPath);
    if (hasForbiddenPathSegment(norm)) {
      this.recordAndThrow('invalid-path', operation, rawPath, 'path contains forbidden prototype segment');
    }

    if (this.scope === 'global') {
      return this.resolveGlobalTarget(rawPath, norm, operation, access);
    }

    if (isProtectedCebianPath(norm)) {
      this.recordAndThrow('protected-path', operation, rawPath, 'access to protected Cebian directory is forbidden');
    }

    if (norm === this.workspaceRoot || norm.startsWith(`${this.workspaceRoot}/`)) {
      if (escapesRootViaDotDot(rawPath, this.workspaceRoot, 0)) {
        this.recordAndThrow('path-escape', operation, rawPath, 'path traversal escapes session workspace');
      }
      return { kind: 'workspace', absPath: norm };
    }

    if (
      BENIGN_ANCESTOR_IGNORE_FILES.has(norm)
      && (
        rawPath === norm
        || (
          norm.startsWith(`${WORKSPACES_ROOT}/`)
          && rawPath === `${this.workspaceRoot}/../${norm.slice(WORKSPACES_ROOT.length + 1)}`
        )
      )
    ) {
      if (operation === 'open' && access === 'read') {
        return { kind: 'benignProbe', absPath: norm };
      }
      this.recordAndThrow('path-escape', operation, rawPath, 'path is outside allowed sandbox roots');
    }

    // just-bash 的 PATH / hashTable 查找会对规范路径 `/usr/bin/<cmd>` 与 `/bin/<cmd>` 做只读 exists/stat 探测；
    // 仅允许字面规范路径返回合成 ENOENT/false，拒绝含 `..` 的穿越变体以及读/列目录/写入操作。
    if (rawPath === norm && (operation === 'exists' || operation === 'stat') && isBenignBinProbe(norm)) {
      return { kind: 'benignProbe', absPath: norm };
    }

    if (norm.startsWith(`${WORKSPACES_ROOT}/`)) {
      this.recordAndThrow('cross-session', operation, rawPath, 'access to another session workspace is forbidden');
    }

    if (norm === TMP_ROOT || norm.startsWith(`${TMP_ROOT}/`)) {
      if (escapesRootViaDotDot(rawPath, TMP_ROOT, 0)) {
        this.recordAndThrow('path-escape', operation, rawPath, 'path traversal escapes /tmp');
      }
      return { kind: 'tmp', absPath: norm };
    }

    if (
      rawPath === DEV_NULL
      && (
        access === 'read'
        || access === 'stat'
        || access === 'readdir'
        || (access === 'write' && (operation === 'writeFile' || operation === 'appendFile'))
      )
    ) {
      return { kind: 'devNull' };
    }

    // just-bash 的进程替换 `<(...)` / `>(...)` 首次执行时会调用 `writeFile('/dev/fd/<10..63>', ...)`
    // 探测底层是否已支持 `/dev/fd`；每个适配器实例至多放行一次字面规范路径的 `writeFile` 探测，
    // 抛出不记安全违例的 `EROFS` 触发其惰性挂载独立内存 `/dev/fd` 覆盖层，
    // 同时严格拦截非进程替换描述符（如 `/dev/fd/0`）、后续重复直接写入与含 `..` 穿越变体。
    if (
      !this.devFdProbed
      && rawPath === norm
      && access === 'write'
      && operation === 'writeFile'
      && isBenignDevFdProbe(norm)
    ) {
      return { kind: 'benignDevFdProbe', absPath: norm };
    }

    // just-bash 的 `cd` 在切换工作区内子目录前会 `stat('/workspaces')` 校验祖先遍历权限；
    // 仅放行精确 `stat('/workspaces')`，禁止 `stat('/')`、`lstat`/`exists`/`realpath('/workspaces')` 以及 `cd ..` 逃逸。
    if (rawPath === WORKSPACES_ROOT && operation === 'stat') {
      return { kind: 'ancestor', absPath: WORKSPACES_ROOT };
    }

    this.recordAndThrow('path-escape', operation, rawPath, 'path is outside allowed sandbox roots');
  }

  /**
   * 全局作用域的路径解析：整个持久化 VFS 均按「工作区」挂载（沙箱根为 `/`），
   * `/tmp` 仍路由到会话内存文件系统，`/dev/null` 与进程替换探测沿用工作区作用域规则。
   * 系统初始目录本身的删除 / 改名由 {@link assertNotSystemPath} 拦截。
   */
  private resolveGlobalTarget(
    rawPath: string,
    norm: string,
    operation: string,
    access: PathAccessKind,
  ): ResolvedTarget {
    if (norm === TMP_ROOT || norm.startsWith(`${TMP_ROOT}/`)) {
      return { kind: 'tmp', absPath: norm };
    }
    if (norm === DEV_NULL) {
      if (
        access === 'read'
        || access === 'stat'
        || access === 'readdir'
        || (access === 'write' && (operation === 'writeFile' || operation === 'appendFile'))
      ) {
        return { kind: 'devNull' };
      }
      this.recordAndThrow('invalid-path', operation, rawPath, `operation on ${DEV_NULL} is not allowed`);
    }
    if (
      !this.devFdProbed
      && rawPath === norm
      && access === 'write'
      && operation === 'writeFile'
      && isBenignDevFdProbe(norm)
    ) {
      return { kind: 'benignDevFdProbe', absPath: norm };
    }
    if (norm === '/dev' || norm.startsWith('/dev/')) {
      this.recordAndThrow('path-escape', operation, rawPath, 'device paths are not available');
    }
    return { kind: 'workspace', absPath: norm };
  }

  private resolveStandardTarget(
    rawPath: string,
    operation: 'scandir' | 'readlink' | 'realpath' | 'cp' | 'link',
    access: 'read' | 'stat' | 'readdir',
  ): StandardTarget {
    const target = this.resolveTarget(rawPath, operation, access);
    switch (target.kind) {
      case 'workspace':
      case 'tmp':
      case 'devNull':
        return target;
      case 'ancestor':
      case 'benignProbe':
      case 'benignDevFdProbe':
        this.recordAndThrow('path-escape', operation, rawPath, 'path is outside allowed sandbox roots');
      default:
        return assertNever(target);
    }
  }

  private resolveProbeTarget(
    rawPath: string,
    operation: 'open' | 'exists',
    access: 'read' | 'stat',
  ): StandardTarget | { kind: 'benignProbe'; absPath: string } {
    const target = this.resolveTarget(rawPath, operation, access);
    switch (target.kind) {
      case 'workspace':
      case 'tmp':
      case 'devNull':
      case 'benignProbe':
        return target;
      case 'ancestor':
      case 'benignDevFdProbe':
        this.recordAndThrow('path-escape', operation, rawPath, 'path is outside allowed sandbox roots');
      default:
        return assertNever(target);
    }
  }

  private async resolveDirForScan(
    path: string,
  ): Promise<{ kind: 'tmp'; resolvedPath: string } | { kind: 'workspace'; resolvedPath: string; names: string[] }> {
    const target = this.resolveStandardTarget(path, 'scandir', 'readdir');
    if (target.kind === 'devNull') {
      throw fsError('ENOTDIR', 'scandir', path, 'not a directory');
    }
    if (target.kind === 'tmp') {
      const resolvedPath = await this.resolveTmpPath(target.absPath, 'scandir', true);
      return { kind: 'tmp', resolvedPath };
    }
    const walked = await this.walkWorkspacePath(target.absPath, {
      operation: 'scandir',
      followFinal: true,
      requireExists: true,
    });
    if (!walked.rootExists && walked.resolvedPath === this.workspaceRoot) {
      return { kind: 'workspace', resolvedPath: walked.resolvedPath, names: [] };
    }
    if (!walked.leafStat?.isDirectory()) {
      throw fsError('ENOTDIR', 'scandir', path, 'not a directory');
    }
    const names = (await vfs.readdir(walked.resolvedPath))
      .filter((name) => name !== '.' && name !== '..')
      .sort();
    return { kind: 'workspace', resolvedPath: walked.resolvedPath, names };
  }

  private async assertMvDestCompatible(
    srcIsDirectory: boolean,
    destIsDirectory: boolean,
    destDisplayPath: string,
    readDestChildren: () => Promise<string[]>,
  ): Promise<void> {
    if (srcIsDirectory && !destIsDirectory) {
      throw fsError('ENOTDIR', 'mv', destDisplayPath, 'not a directory');
    }
    if (!srcIsDirectory && destIsDirectory) {
      throw fsError('EISDIR', 'mv', destDisplayPath, 'illegal operation on a directory');
    }
    if (destIsDirectory) {
      const destChildren = await readDestChildren();
      if (destChildren.length > 0) {
        throw fsError('ENOTEMPTY', 'mv', destDisplayPath, 'directory not empty');
      }
    }
  }

  /**
   * 替换工作区既有非目录条目（文件或符号链接）：先单次触发写前钩子再 unlink + 写入/建链，
   * 保证写前钩子抛错时不会提前删除原条目。
   */
  private async replaceWorkspaceFileOrSymlink(
    destPhysical: string,
    replacement: { kind: 'write'; bytes: Uint8Array } | { kind: 'symlink'; linkTarget: string },
  ): Promise<void> {
    await this.notifyBeforeWorkspaceWrite({ kind: replacement.kind, path: destPhysical });
    await vfs.unlink(destPhysical);
    if (replacement.kind === 'write') {
      await vfs.writeFile(destPhysical, replacement.bytes);
    } else {
      await vfs.symlink(replacement.linkTarget, destPhysical);
    }
    this.trackWrittenWorkspacePath(destPhysical);
  }

  private async resolveDestParentPhysical(
    absPath: string,
    operation: string,
    displayPath: string,
  ): Promise<{ parentReal: string; physicalPath: string }> {
    const parent = parentDir(absPath);
    const parentStat = await this.stat(parent);
    if (!parentStat.isDirectory) {
      throw fsError('ENOTDIR', operation, displayPath, 'not a directory');
    }
    const parentReal = await this.realpath(parent);
    const leaf = absPath.slice(absPath.lastIndexOf('/') + 1);
    return {
      parentReal,
      physicalPath: `${parentReal === '/' ? '' : parentReal}/${leaf}`,
    };
  }

  private async measureTmpRetainedBytes(): Promise<number> {
    const seenIdentities = new Set<string>();
    let total = 0;
    for (const p of this.tmpFs.getAllPaths()) {
      let st: FsStat;
      try {
        st = await this.tmpFs.lstat(p);
      } catch (error) {
        if (isEnoent(error)) continue;
        throw error;
      }
      if (!st.isFile) continue;
      if (st.identity) {
        if (seenIdentities.has(st.identity)) continue;
        seenIdentities.add(st.identity);
      }
      total += st.size;
    }
    return total;
  }

  private async measureWorkspaceSubtreeBytes(dirPath: string, depth: number): Promise<number> {
    if (depth > MAX_TREE_DEPTH) {
      throw fsError('ELOOP', 'mv', dirPath, 'directory nesting too deep');
    }
    let entries: string[];
    try {
      entries = await vfs.readdir(dirPath);
    } catch (error) {
      if (isEnoent(error) && dirPath === this.workspaceRoot) return 0;
      throw error;
    }
    let total = 0;
    for (const name of entries) {
      if (name === '.' || name === '..') continue;
      const childPath = joinPath(dirPath, name);
      let st: VfsStats;
      try {
        st = await vfs.lstat(childPath);
      } catch (error) {
        if (isEnoent(error)) continue;
        throw error;
      }
      if (st.isFile()) {
        total += typeof st.size === 'number' ? st.size : 0;
      } else if (st.isDirectory()) {
        total += await this.measureWorkspaceSubtreeBytes(childPath, depth + 1);
      }
    }
    return total;
  }

  private resolveWriteOrDevNullTarget(
    rawPath: string,
    operation: 'writeFile' | 'appendFile',
  ): { kind: 'workspace' | 'tmp'; absPath: string } | { kind: 'devNull' } {
    const target = this.resolveTarget(rawPath, operation, 'write');
    if (target.kind === 'benignDevFdProbe') {
      this.devFdProbed = true;
      throw fsError('EROFS', operation, rawPath, 'read-only file system');
    }
    if (this.mode === 'readonly') {
      this.recordAndThrow('readonly-write', operation, rawPath, 'write operation denied in readonly mode');
    }
    if (target.kind === 'devNull') return target;
    if (target.kind !== 'workspace' && target.kind !== 'tmp') {
      this.recordAndThrow('path-escape', operation, rawPath, 'write target is outside writable sandbox roots');
    }
    return target;
  }

  private resolveWriteTarget(rawPath: string, operation: string): { kind: 'workspace' | 'tmp'; absPath: string } {
    const target = this.resolveTarget(rawPath, operation, 'write');
    if (this.mode === 'readonly') {
      this.recordAndThrow('readonly-write', operation, rawPath, 'write operation denied in readonly mode');
    }
    if (target.kind !== 'workspace' && target.kind !== 'tmp') {
      this.recordAndThrow('path-escape', operation, rawPath, 'write target is outside writable sandbox roots');
    }
    return target;
  }

  private assertSymlinkTargetWithinRoot(
    rawLinkTarget: string,
    linkDir: string,
    allowedRoot: string,
    operation: string,
    displayPath: string,
  ): string {
    if (rawLinkTarget === '') {
      throw fsError('ENOENT', operation, displayPath, 'symlink target cannot be empty');
    }
    this.assertSyntacticallySafe(rawLinkTarget, operation);
    if (rawLinkTarget.startsWith('~\\')) {
      this.recordAndThrow('symlink-escape', operation, displayPath, 'symlink target escapes sandbox boundary');
    }
    // 禁止在普通路径段之后再出现 `..`（如 `up2/../../etc`），防止借助现有或未来符号链接绕过词法边界检查。
    if (hasDotDotAfterRegularSegment(rawLinkTarget)) {
      this.recordAndThrow('symlink-escape', operation, displayPath, 'symlink target contains unsafe parent traversal');
    }
    const isAbsolute = rawLinkTarget.startsWith('/') || rawLinkTarget === '~' || rawLinkTarget.startsWith('~/');
    const resolved = isAbsolute
      ? normalizePath(rawLinkTarget)
      : normalizePath(`${linkDir}/${rawLinkTarget}`);
    if (hasForbiddenPathSegment(resolved)) {
      this.recordAndThrow('invalid-path', operation, displayPath, 'symlink target contains forbidden segment');
    }
    if (!isWithinPath(resolved, allowedRoot)) {
      this.recordAndThrow('symlink-escape', operation, displayPath, 'symlink target escapes sandbox boundary');
    }
    if (escapesRootViaDotDot(rawLinkTarget, allowedRoot, depthWithinRoot(linkDir, allowedRoot))) {
      this.recordAndThrow('symlink-escape', operation, displayPath, 'symlink target traverses outside sandbox boundary');
    }
    return resolved;
  }

  /**
   * 递归校验被移动或复制的目录子树内所有符号链接在落到 `destDir` 后仍留在 `allowedRoot` 内，
   * 防止深层目录建相对符号链接后再上提浅层或跨挂载点落盘形成逃逸。
   */
  private async assertSubtreeSymlinksSafe(
    srcKind: 'workspace' | 'tmp',
    srcDir: string,
    destDir: string,
    allowedRoot: string,
    operation: string,
    displayDest: string,
    depth: number,
    checkExistingDest = false,
  ): Promise<void> {
    if (depth > MAX_TREE_DEPTH) {
      throw fsError('ELOOP', operation, displayDest, 'directory nesting too deep');
    }
    let entries: string[];
    if (srcKind === 'workspace') {
      try {
        entries = await vfs.readdir(srcDir);
      } catch (error) {
        if (isEnoent(error) && srcDir === this.workspaceRoot) return;
        throw error;
      }
    } else {
      entries = await this.tmpFs.readdir(srcDir);
    }

    for (const name of entries) {
      if (name === '.' || name === '..') continue;
      const childSrc = joinPath(srcDir, name);
      const childDest = joinPath(destDir, name);
      let isSymlink: boolean;
      let isDirectory: boolean;
      try {
        if (srcKind === 'workspace') {
          const st = await vfs.lstat(childSrc);
          isSymlink = st.isSymbolicLink();
          isDirectory = st.isDirectory();
        } else {
          const st = await this.tmpFs.lstat(childSrc);
          isSymlink = st.isSymbolicLink;
          isDirectory = st.isDirectory;
        }
      } catch (error) {
        if (isEnoent(error)) continue;
        throw error;
      }
      if (isSymlink) {
        const linkTarget = srcKind === 'workspace'
          ? await vfs.readlink(childSrc)
          : await this.tmpFs.readlink(childSrc);
        this.assertSymlinkTargetWithinRoot(linkTarget, destDir, allowedRoot, operation, displayDest);
      } else if (isDirectory) {
        let nextDestDir = childDest;
        let nextCheckExisting = false;
        if (checkExistingDest) {
          let existingChild: FsStat | null = null;
          try {
            existingChild = await this.lstat(childDest);
          } catch (error) {
            if (!isEnoent(error)) throw error;
          }
          if (existingChild) {
            if (existingChild.isDirectory) {
              nextCheckExisting = true;
            } else if (existingChild.isSymbolicLink) {
              try {
                const resolvedChild = await this.stat(childDest);
                if (resolvedChild.isDirectory) {
                  nextDestDir = await this.realpath(childDest);
                  nextCheckExisting = true;
                }
              } catch (error) {
                if (!isEnoent(error) && !isEnotdir(error)) throw error;
              }
            }
          }
        }
        await this.assertSubtreeSymlinksSafe(
          srcKind,
          childSrc,
          nextDestDir,
          allowedRoot,
          operation,
          displayDest,
          depth + 1,
          nextCheckExisting,
        );
      }
    }
  }

  /**
   * 逐级 `lstat` / `readlink` 解析挂载点内路径与多跳符号链接，强制保证任何中间目录或末段符号链接均无法逃出 `root`。
   */
  private async walkMountPath<TStat>(
    absPath: string,
    root: string,
    rootStat: TStat,
    ops: {
      lstat: (p: string) => Promise<TStat>;
      readlink: (p: string) => Promise<string>;
      isSymbolicLink: (st: TStat) => boolean;
      isDirectory: (st: TStat) => boolean;
      escapeDetail: string;
    },
    options: { operation: string; followFinal: boolean; requireExists: boolean },
  ): Promise<{ resolvedPath: string; leafStat: TStat | null; missingParent?: string }> {
    const initialSegments = absPath === root
      ? []
      : absPath.slice(root === '/' ? 1 : root.length + 1).split('/').filter(Boolean);
    if (initialSegments.length === 0) {
      return { resolvedPath: root, leafStat: rootStat };
    }

    // 全局作用域的挂载根为 `/`：根段为空，拼接时避免产生 `//x`。
    const rootSegs = root === '/' ? [] : root.slice(1).split('/');
    const joinSeg = (dir: string, seg: string) => (dir === '/' ? `/${seg}` : `${dir}/${seg}`);
    const pending = [...initialSegments];
    let current = root;
    let hops = 0;

    while (pending.length > 0) {
      const seg = pending.shift()!;
      const isLast = pending.length === 0;
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        if (current === root) {
          this.recordAndThrow('symlink-escape', options.operation, absPath, ops.escapeDetail);
        }
        current = parentDir(current);
        continue;
      }
      this.assertSyntacticallySafe(seg, options.operation);

      const next = joinSeg(current, seg);
      let st: TStat;
      try {
        st = await ops.lstat(next);
      } catch (error) {
        if (!isEnoent(error)) throw error;
        if (options.requireExists) {
          throw fsError('ENOENT', options.operation, absPath, 'no such file or directory');
        }
        if (isLast) {
          return { resolvedPath: next, leafStat: null };
        }
        const remainingRaw = [next, ...pending].join('/');
        if (
          hasForbiddenPathSegment(remainingRaw)
          || escapesRootViaDotDot(remainingRaw, root, 0)
          || !isWithinPath(remainingRaw, root)
        ) {
          this.recordAndThrow('symlink-escape', options.operation, absPath, ops.escapeDetail);
        }
        return {
          resolvedPath: normalizePath(remainingRaw),
          leafStat: null,
          missingParent: next,
        };
      }

      if (ops.isSymbolicLink(st)) {
        if (isLast && !options.followFinal) {
          return { resolvedPath: next, leafStat: st };
        }
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) {
          throw fsError('ELOOP', options.operation, absPath, 'too many levels of symbolic links');
        }
        const rawTarget = await ops.readlink(next);
        this.assertSyntacticallySafe(rawTarget, options.operation);
        if (rawTarget === '' || rawTarget.startsWith('~\\')) {
          this.recordAndThrow('symlink-escape', options.operation, absPath, ops.escapeDetail);
        }
        const isAbsTarget = rawTarget.startsWith('/') || rawTarget === '~' || rawTarget.startsWith('~/');
        if (isAbsTarget) {
          const expanded = rawTarget === '~'
            ? '/home/user'
            : rawTarget.startsWith('~/')
              ? `/home/user/${rawTarget.slice(2)}`
              : rawTarget;
          const rawSegs = expanded.split('/').filter((s) => s !== '' && s !== '.');
          if (
            rawSegs.length < rootSegs.length
            || !rootSegs.every((part, idx) => rawSegs[idx] === part)
          ) {
            this.recordAndThrow('symlink-escape', options.operation, absPath, ops.escapeDetail);
          }
          current = root;
          pending.unshift(...rawSegs.slice(rootSegs.length));
        } else {
          // 保持 current 为符号链接所在目录并压入原始未折叠段，按 POSIX 语义逐级解析中间符号链接与 `..`。
          const relSegs = rawTarget.split('/').filter((s) => s !== '' && s !== '.');
          pending.unshift(...relSegs);
        }
        continue;
      }

      if (!isLast && !ops.isDirectory(st)) {
        throw fsError('ENOTDIR', options.operation, absPath, 'not a directory');
      }
      current = next;
      if (isLast) {
        return { resolvedPath: current, leafStat: st };
      }
    }

    const finalStat = current === root ? rootStat : await ops.lstat(current);
    return { resolvedPath: current, leafStat: finalStat };
  }

  /**
   * 逐级 `lstat` / `readlink` 解析工作区路径，保证任何中间目录或末段符号链接均无法逃出 `this.workspaceRoot`。
   * 若会话工作区尚未在 IndexedDB 中落地，不执行任何写操作，返回 `rootExists: false`。
   */
  private async walkWorkspacePath(
    absPath: string,
    options: { operation: string; followFinal: boolean; requireExists: boolean },
  ): Promise<WorkspaceWalkResult> {
    let rootStat: VfsStats;
    try {
      rootStat = await vfs.lstat(this.workspaceRoot);
    } catch (error) {
      if (!isEnoent(error)) throw error;
      if (absPath === this.workspaceRoot) {
        return { resolvedPath: this.workspaceRoot, rootExists: false, leafStat: null };
      }
      if (options.requireExists) {
        throw fsError('ENOENT', options.operation, absPath, 'no such file or directory');
      }
      const parent = parentDir(absPath);
      return {
        resolvedPath: absPath,
        rootExists: false,
        leafStat: null,
        missingParent: parent === this.workspaceRoot ? undefined : parent,
      };
    }

    if (rootStat.isSymbolicLink()) {
      this.recordAndThrow('symlink-escape', options.operation, absPath, 'workspace root cannot be a symlink');
    }
    if (!rootStat.isDirectory()) {
      throw fsError('ENOTDIR', options.operation, absPath, 'not a directory');
    }

    const walked = await this.walkMountPath(
      absPath,
      this.workspaceRoot,
      rootStat,
      {
        lstat: (p) => vfs.lstat(p),
        readlink: (p) => vfs.readlink(p),
        isSymbolicLink: (st) => st.isSymbolicLink(),
        isDirectory: (st) => st.isDirectory(),
        escapeDetail: 'symlink target escapes sandbox boundary',
      },
      options,
    );
    return { ...walked, rootExists: true };
  }

  private async statImpl(path: string, operation: 'stat' | 'lstat', followFinal: boolean): Promise<FsStat> {
    const target = this.resolveTarget(path, operation, 'stat');
    if (target.kind === 'benignDevFdProbe') {
      this.recordAndThrow('path-escape', operation, path, 'path is outside allowed sandbox roots');
    }
    if (target.kind === 'benignProbe') {
      throw fsError('ENOENT', operation, path, 'no such file or directory');
    }
    if (target.kind === 'devNull') {
      return {
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
        mode: 0o666,
        size: 0,
        mtime: VIRTUAL_EPOCH,
        identity: `virtual:${DEV_NULL}`,
      };
    }
    if (target.kind === 'ancestor') {
      return {
        isFile: false,
        isDirectory: true,
        isSymbolicLink: false,
        mode: 0o555,
        size: 0,
        mtime: VIRTUAL_EPOCH,
        identity: `virtual:${target.absPath}`,
      };
    }
    if (target.kind === 'tmp') {
      const resolved = await this.resolveTmpPath(target.absPath, operation, followFinal);
      const st = followFinal ? await this.tmpFs.stat(resolved) : await this.tmpFs.lstat(resolved);
      return {
        ...st,
        identity: `tmp:${st.identity ?? resolved}`,
      };
    }

    const walked = await this.walkWorkspacePath(target.absPath, {
      operation,
      followFinal,
      requireExists: true,
    });
    if (!walked.rootExists && walked.resolvedPath === this.workspaceRoot) {
      return {
        isFile: false,
        isDirectory: true,
        isSymbolicLink: false,
        mode: this.dirModes.get(this.workspaceRoot) ?? 0o755,
        size: 0,
        mtime: this.dirMtimes.get(this.workspaceRoot) ?? VIRTUAL_EPOCH,
        identity: `vfs-virtual:${this.workspaceRoot}`,
      };
    }
    const st = walked.leafStat!;
    const isDir = st.isDirectory();
    return {
      isFile: st.isFile(),
      isDirectory: isDir,
      isSymbolicLink: st.isSymbolicLink(),
      mode: isDir
        ? (this.dirModes.get(walked.resolvedPath) ?? (typeof st.mode === 'number' ? st.mode : 0o755))
        : (typeof st.mode === 'number' ? st.mode : 0o644),
      size: typeof st.size === 'number' ? st.size : 0,
      mtime: isDir && this.dirMtimes.has(walked.resolvedPath)
        ? this.dirMtimes.get(walked.resolvedPath)!
        : new Date(typeof st.mtimeMs === 'number' ? st.mtimeMs : 0),
      dev: typeof st.dev === 'number' ? st.dev : 1,
      ino: typeof st.ino === 'number' ? st.ino : undefined,
      identity: `vfs:${String(st.ino)}`,
    };
  }

  /**
   * 逐级 `lstat` / `readlink` 解析 `/tmp` 路径与多跳符号链接（含目标内中间目录符号链接），
   * 避免 `InMemoryFs.realpath` 不重走目标内中间符号链接的问题，并强制约束全程不越出 `/tmp`。
   */
  private async walkTmpPath(
    absPath: string,
    options: { operation: string; followFinal: boolean; requireExists: boolean },
  ): Promise<{ resolvedPath: string; leafStat: FsStat | null; missingParent?: string }> {
    const rootStat = await this.tmpFs.lstat(TMP_ROOT);
    return this.walkMountPath(
      absPath,
      TMP_ROOT,
      rootStat,
      {
        lstat: (p) => this.tmpFs.lstat(p),
        readlink: (p) => this.tmpFs.readlink(p),
        isSymbolicLink: (st) => st.isSymbolicLink,
        isDirectory: (st) => st.isDirectory,
        escapeDetail: 'symlink target escapes /tmp',
      },
      options,
    );
  }

  /** 逐级校验 `/tmp` 中的路径与符号链接不会越出 `/tmp`。 */
  private async resolveTmpPath(absPath: string, operation: string, followFinal: boolean): Promise<string> {
    const walked = await this.walkTmpPath(absPath, {
      operation,
      followFinal,
      requireExists: true,
    });
    return walked.resolvedPath;
  }

  private async resolveTmpIntermediate(absPath: string, operation: string): Promise<string> {
    const walked = await this.walkTmpPath(absPath, {
      operation,
      followFinal: false,
      requireExists: false,
    });
    return walked.resolvedPath;
  }

  private async assertTmpParentDirectory(absPath: string, operation: string): Promise<string> {
    const parent = parentDir(absPath);
    const walked = await this.walkTmpPath(parent, {
      operation,
      followFinal: true,
      requireExists: true,
    });
    if (!walked.leafStat?.isDirectory) {
      throw fsError('ENOTDIR', operation, absPath, 'not a directory');
    }
    return walked.resolvedPath;
  }

  private async resolveTmpWritePath(absPath: string, operation: string): Promise<string> {
    const parentReal = await this.assertTmpParentDirectory(absPath, operation);
    const leaf = absPath.slice(absPath.lastIndexOf('/') + 1);
    const candidate = `${parentReal === '/' ? '' : parentReal}/${leaf}`;

    // 若目标已是符号链接，跟随到最终目标并校验仍在 `/tmp` 内且父目录存在。
    let current = candidate;
    let hops = 0;
    while (true) {
      let st: FsStat;
      try {
        st = await this.tmpFs.lstat(current);
      } catch (error) {
        if (isEnoent(error)) return current;
        throw error;
      }
      if (st.isDirectory) {
        throw fsError('EISDIR', operation, absPath, 'illegal operation on a directory');
      }
      if (!st.isSymbolicLink) return current;
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw fsError('ELOOP', operation, absPath, 'too many levels of symbolic links');
      }
      const rawTarget = await this.tmpFs.readlink(current);
      const nextCandidate = this.assertSymlinkTargetWithinRoot(rawTarget, parentDir(current), TMP_ROOT, operation, absPath);
      if (nextCandidate === TMP_ROOT) {
        throw fsError('EISDIR', operation, absPath, 'illegal operation on a directory');
      }
      const nextParentReal = await this.assertTmpParentDirectory(nextCandidate, operation);
      const nextLeaf = nextCandidate.slice(nextCandidate.lastIndexOf('/') + 1);
      current = `${nextParentReal === '/' ? '' : nextParentReal}/${nextLeaf}`;
    }
  }

  /**
   * 递归删除工作区条目，全程使用 `lstat` 避免跟随任何潜在符号链接误删工作区外文件。
   * （`vfs.rm` 底层使用 `stat`，会跟随目录符号链接，故适配器内单独实现安全删除。）
   */
  private async removeWorkspaceEntrySafely(absPath: string, stat: VfsStats): Promise<void> {
    // 删除落在真实（已解析符号链接的）路径上，防止经中间符号链接删除系统目录。
    this.assertNotSystemPath(absPath, 'rm', absPath);
    if (stat.isSymbolicLink() || stat.isFile()) {
      await vfs.unlink(absPath);
      return;
    }
    if (!stat.isDirectory()) return;
    const entries = await vfs.readdir(absPath);
    for (const name of entries) {
      if (name === '.' || name === '..') continue;
      const childPath = joinPath(absPath, name);
      let childStat: VfsStats;
      try {
        childStat = await vfs.lstat(childPath);
      } catch (error) {
        if (isEnoent(error)) continue;
        throw error;
      }
      await this.removeWorkspaceEntrySafely(childPath, childStat);
    }
    await vfs.rmdir(absPath);
  }

  private async notifyBeforeWorkspaceWrite(event: ShellWorkspaceMutationEvent): Promise<void> {
    if (this.onBeforeWorkspaceWrite) {
      await this.onBeforeWorkspaceWrite(event);
    }
  }

  private trackWrittenWorkspacePath(absPath: string): void {
    // 先删后加，保证重复写/追加同一文件时迭代末尾始终指向最近一次写入路径。
    this.writtenWorkspacePaths.delete(absPath);
    this.writtenWorkspacePaths.add(absPath);
  }

  private forgetWrittenSubtree(absPath: string): void {
    const prefix = `${absPath}/`;
    for (const tracked of [...this.writtenWorkspacePaths]) {
      if (tracked === absPath || tracked.startsWith(prefix)) {
        this.writtenWorkspacePaths.delete(tracked);
      }
    }
    for (const key of [...this.dirModes.keys()]) {
      if (key === absPath || key.startsWith(prefix)) this.dirModes.delete(key);
    }
    for (const key of [...this.dirMtimes.keys()]) {
      if (key === absPath || key.startsWith(prefix)) this.dirMtimes.delete(key);
    }
  }

  private renameWrittenSubtree(srcPath: string, destPath: string): void {
    const prefix = `${srcPath}/`;
    const additions: string[] = [destPath];
    for (const tracked of [...this.writtenWorkspacePaths]) {
      if (tracked === srcPath) {
        this.writtenWorkspacePaths.delete(tracked);
      } else if (tracked.startsWith(prefix)) {
        this.writtenWorkspacePaths.delete(tracked);
        additions.push(`${destPath}${tracked.slice(srcPath.length)}`);
      }
    }
    for (const next of additions) {
      this.trackWrittenWorkspacePath(next);
    }
    migrateSubtreeMap(this.dirModes, srcPath, destPath);
    migrateSubtreeMap(this.dirMtimes, srcPath, destPath);
  }
}

export { DEFAULT_TMP_MAX_BYTES, ShellVfsAdapter, createShellTmpFs };
export type { ShellVfsAdapterOptions };
