/**
 * Virtual File System — Node.js fs/promises-like API backed by IndexedDB.
 *
 * Uses @isomorphic-git/lightning-fs under the hood.
 * Import { vfs } anywhere to read/write files in a persistent virtual FS.
 *
 * IndexedDB database: "cebian-vfs" (separate from Dexie's "cebian" DB).
 *
 * NOTE: Do NOT import this module from content scripts — IndexedDB is scoped
 * to the host page origin there, not the extension origin.
 */
import FS from '@isomorphic-git/lightning-fs';
import { VfsFileStore } from './vfs-file-store';
import { CEBIAN_HOME, UPLOADS_ROOT, WORKSPACES_ROOT } from './vfs-paths';

const VFS_NAME = 'cebian-vfs';

interface StagedReplacement {
  tree?: FS.SuperBlock;
  commit?: Promise<void>;
}

// LightningFS 会延迟提交目录。覆盖期间保留内存目录引用，后台刷新与本次提交共享结果。
class VfsStore extends VfsFileStore {
  private staging?: StagedReplacement;

  override async saveSuperblock(tree: FS.SuperBlock | Uint8Array) {
    if (!this.staging) return super.saveSuperblock(tree);
    if (!(tree instanceof Map)) throw new Error('Unsupported VFS directory format.');
    this.staging.tree = tree;
    return this.staging.commit;
  }

  async replace(path: string, original: number, data: Uint8Array) {
    const fs = pfs();
    const temporary = await availableName('', crypto.randomUUID(), false);
    const stage: StagedReplacement = {};
    this.staging = stage;
    let discard: number | undefined;
    try {
      await fs.writeFile('/' + temporary, data);
      const { ino, mtimeMs } = await fs.lstat('/' + temporary);
      discard = ino;
      await fs.flush();
      const tree = stage.tree;
      const root = tree?.get('/');
      if (!tree || !(root instanceof Map) || !root.has(temporary)) throw new Error('Missing staged VFS entry.');
      const replacement = root.get(temporary);
      root.delete(temporary);

      // LightningFS 目录是嵌套 Map。只复制目标的祖先，提交成功后才切换内存中的目录项。
      const snapshot = new Map(tree);
      let live = tree;
      let copy = snapshot;
      const parts = path.slice(1).split('/');
      const name = parts.pop()!;
      for (const part of ['/', ...parts]) {
        live = live.get(part);
        const child = new Map(live);
        copy.set(part, child);
        copy = child;
      }
      copy.set(name, replacement);
      stage.commit = super.saveSuperblock(snapshot);
      await stage.commit;
      live.set(name, replacement);
      discard = original;
      return { ino, mtimeMs };
    } finally {
      this.staging = undefined;
      // 清理失败只会留下未引用的分块，不能把旧名称或临时名称重新写回目录。
      if (discard !== undefined) {
        await this.unlink(discard).catch(error => console.warn('[vfs] Could not reclaim unused inode', error));
      }
    }
  }
}

const store = new VfsStore(VFS_NAME);

// Lazy-initialized singleton — defers IndexedDB connection until first use.
let _pfs: FS.PromisifiedFS | null = null;
function pfs(): FS.PromisifiedFS {
  if (!_pfs) {
    _pfs = new FS(VFS_NAME, { db: store }).promises;
  }
  return _pfs;
}

// ─── Bootstrap: ensure default directories exist ───

const DEFAULT_DIRS = [
  '/home', '/home/user', CEBIAN_HOME,
  `${CEBIAN_HOME}/skills`, `${CEBIAN_HOME}/prompts`, `${CEBIAN_HOME}/memories`,
  WORKSPACES_ROOT, UPLOADS_ROOT,
];
let _bootstrapPromise: Promise<void> | null = null;

/**
 * Called once lazily before the first VFS operation.
 * Uses a shared promise so concurrent callers all await the same bootstrap.
 */
function ensureDefaults(): Promise<void> {
  if (!_bootstrapPromise) {
    _bootstrapPromise = (async () => {
      for (const dir of DEFAULT_DIRS) {
        try {
          await pfs().mkdir(dir);
        } catch (e: any) {
          if (e.code !== 'EEXIST') throw e;
        }
      }
    })();
  }
  return _bootstrapPromise;
}

// ─── Helpers ───

/**
 * Normalize a virtual path: resolve `~` to `/home/user`, resolve `.` / `..`,
 * deduplicate slashes, strip trailing slash, ensure absolute.
 * Prevents path confusion from agent-generated inputs.
 */
export function normalizePath(p: string): string {
  // Resolve ~ and ~/ to /home/user
  if (p === '~') p = '/home/user';
  else if (p.startsWith('~/')) p = '/home/user/' + p.slice(2);
  if (!p || p[0] !== '/') p = '/' + p;
  const parts = p.split('/');
  const resolved: string[] = [];
  for (const seg of parts) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { resolved.pop(); continue; }
    resolved.push(seg);
  }
  return '/' + resolved.join('/');
}

/** Encode each `/`-separated segment with `encodeURIComponent` so `/` stays as
 *  a separator. Useful for embedding a relative VFS path in a URL fragment. */
export function encodeRelPath(rel: string): string {
  return rel.split('/').map(encodeURIComponent).join('/');
}

/** macOS / Windows 打包的 zip 里常见的垃圾条目，调用方在把归档解压进 VFS
 *  时静默丢弃。 */
export function isJunkPath(p: string): boolean {
  if (p.startsWith('__MACOSX/')) return true;
  const base = p.split('/').pop() ?? '';
  return base === '.DS_Store' || base === 'Thumbs.db';
}

/** 判断从 zip 归档取出的相对 POSIX 路径是否可安全解压进 VFS——即不会逃出其
 *  容器。拒绝空路径、反斜杠、控制字符、绝对路径、Windows 盘符以及任何 `.` /
 *  `..` / 空段。返回布尔值，便于各调用方抛出自己的领域错误（zip-slip 防护）。 */
export function isSafeRelPath(p: string): boolean {
  if (!p) return false;
  if (p.includes('\\')) return false;
  // 控制字符与 NUL。
  if (/[\x00-\x1f]/.test(p)) return false;
  if (p.startsWith('/')) return false;
  // 拒绝形如 `C:` 的 Windows 盘符。
  if (/^[a-zA-Z]:/.test(p)) return false;
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') return false;
  }
  return true;
}

/** 结构性目录清单：这些目录是「容器」，恢复 / 清空时应保证它们恒为目录——既不被当作
 *  文件写入，清空时也只清「内容」、保留目录节点本身。目前这条约束由 backup 恢复链路
 *  （`planVfsWrites` / `restoreVfs`）强制执行；vfs.ts 的底层 mutator（writeFile / rm /
 *  rename）并不内建此守卫，调用方若要新增「会破坏结构根」的操作需自行参考此清单。以后
 *  新增结构目录只改这一处。值为 normalizePath 后的绝对路径，与 backup 的分类根（技能 /
 *  提示词 / 工作区）一致。 */
export const PROTECTED_VFS_ROOTS: readonly string[] = [
  '/',
  WORKSPACES_ROOT,
  UPLOADS_ROOT,
  `${CEBIAN_HOME}/skills`,
  `${CEBIAN_HOME}/prompts`,
];

/** 判断一个绝对路径是否正好是某个受保护根目录（按 normalizePath 归一化后逐一比对）。
 *  注意是「正好等于」，不含其子孙——子孙是普通文件 / 目录，不受此约束。 */
export function isProtectedVfsRoot(absPath: string): boolean {
  const norm = normalizePath(absPath);
  return PROTECTED_VFS_ROOTS.some((r) => normalizePath(r) === norm);
}

function parentDir(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx <= 0 ? '/' : filePath.slice(0, idx);
}

// ─── Change event channel ───

/** Kind of VFS mutation surfaced to listeners. */
export type VfsChangeKind = 'write' | 'delete' | 'rename';

/** A successful VFS mutation. Emitted synchronously after the underlying
 *  IndexedDB write resolves. Modeled as a discriminated union so that
 *  narrowing on `kind` guarantees `oldPath` is present on `rename`. */
export type VfsChangeEvent =
  | { kind: 'write'; path: string; metadataOnly?: true }
  | { kind: 'delete'; path: string }
  | { kind: 'rename'; path: string; oldPath: string };

type VfsChangeListener = (event: VfsChangeEvent) => void;

const _listeners = new Set<VfsChangeListener>();

/** Notify all listeners in THIS context. Listener errors are logged via
 *  console.warn but never propagated — a buggy subscriber must not be
 *  able to fail the originating VFS operation. */
function emitLocal(event: VfsChangeEvent): void {
  for (const listener of _listeners) {
    try {
      listener(event);
    } catch (err) {
      console.warn('[vfs] listener threw on', event, err);
    }
  }
}

const MSG_TYPE = 'cebian:vfs:change' as const;

interface VfsBroadcastMessage {
  type: typeof MSG_TYPE;
  event: VfsChangeEvent;
}

/** Called by VFS mutations on success. Notifies local listeners, then
 *  broadcasts to other extension contexts via chrome.runtime.sendMessage.
 *
 *  We use chrome.runtime.sendMessage (not BroadcastChannel) because MV3
 *  service workers do not wake from BroadcastChannel messages — only
 *  chrome.runtime events can wake an idle SW. Without that wake-up, a UI
 *  write while the SW is asleep would leave the SW's in-memory caches
 *  stale until the next unrelated wake event. */
function emitChange(event: VfsChangeEvent): void {
  emitLocal(event);
  try {
    const msg: VfsBroadcastMessage = { type: MSG_TYPE, event };
    chrome.runtime.sendMessage(msg).catch(() => {
      // "Could not establish connection. Receiving end does not exist."
      // — normal when no UI pages are open and the sender is the SW.
      // Local listeners already ran above; nothing else to do.
    });
  } catch {
    // chrome.runtime may be unavailable in some test environments.
    // In-process notification (above) is still functional.
  }
}

// Bridge: receive cross-context broadcasts and re-emit them locally so
// the rest of this module looks single-context. Registered exactly once
// per realm — ES modules are evaluated at most once. In MV3 SW the
// listener registers during top-level boot, BEFORE Chrome dispatches
// any pending wake-up message, so no broadcast is lost.
try {
  chrome.runtime.onMessage.addListener((msg: unknown) => {
    const m = msg as Partial<VfsBroadcastMessage> | null;
    if (
      m?.type === MSG_TYPE &&
      m.event &&
      typeof m.event.kind === 'string' &&
      typeof m.event.path === 'string'
    ) {
      emitLocal(m.event);
    }
    return false; // We never reply; don't hold the channel open.
  });
} catch {
  /* in-process only fallback */
}

/** Subscribe to VFS mutations. The listener fires for changes that
 *  originate in this context AND for changes broadcast from other
 *  extension contexts. Returns an unsubscribe function.
 *
 *  Listeners must avoid writing back the same path they just received,
 *  or they will trigger an infinite feedback loop. If you need to react
 *  with a write, gate it so the listener does not re-fire on its own
 *  output. */
function onChange(listener: VfsChangeListener): () => void {
  _listeners.add(listener);
  return () => { _listeners.delete(listener); };
}

// ─── Extended methods ───

interface MkdirOptions {
  recursive?: boolean;
  mode?: number;
}

/**
 * Create a directory. Supports `{ recursive: true }` like Node.js.
 */
async function mkdir(dirPath: string, opts?: MkdirOptions | number): Promise<void> {
  await ensureDefaults();
  dirPath = normalizePath(dirPath);
  const recursive = typeof opts === 'object' && opts?.recursive;
  const mode = typeof opts === 'number' ? opts : (typeof opts === 'object' ? opts?.mode : undefined);
  const mkdirOpts = mode !== undefined ? { mode } : undefined;

  if (!recursive) {
    return pfs().mkdir(dirPath, mkdirOpts);
  }

  const parts = dirPath.split('/').filter(Boolean);
  let current = '';
  for (const part of parts) {
    current += '/' + part;
    try {
      await pfs().mkdir(current, mkdirOpts);
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
}

interface RmOptions {
  recursive?: boolean;
  force?: boolean;
}

/**
 * Remove a file or directory. Supports `{ recursive: true, force: true }` like Node.js.
 *
 * Implementation detail: the recursive descent runs in `rmImpl` and does
 * NOT emit change events per leaf — the outer `rm` emits exactly once for
 * the top-level path on success. Subscribers that care about subtree
 * changes filter with `event.path.startsWith(deletedPath + '/')`.
 */
async function rmImpl(targetPath: string, opts?: RmOptions): Promise<void> {
  // targetPath is already normalized by the outer `rm` (and by parent
  // recursive calls), so we skip normalization and the bootstrap check
  // here — saves a few ops per leaf during recursive deletes.
  const recursive = opts?.recursive ?? false;
  const force = opts?.force ?? false;

  let info;
  try {
    info = await pfs().stat(targetPath);
  } catch (e: any) {
    if (force && e.code === 'ENOENT') return;
    throw e;
  }

  if (info.isFile() || info.isSymbolicLink()) {
    return pfs().unlink(targetPath);
  }

  if (!info.isDirectory()) return;

  if (recursive) {
    const entries = await pfs().readdir(targetPath);
    for (const entry of entries) {
      const childPath = targetPath === '/' ? `/${entry}` : `${targetPath}/${entry}`;
      await rmImpl(childPath, { recursive: true, force });
    }
  }

  return pfs().rmdir(targetPath);
}

async function rm(targetPath: string, opts?: RmOptions): Promise<void> {
  await ensureDefaults();
  const normalized = normalizePath(targetPath);
  await rmImpl(normalized, opts);
  emitChange({ kind: 'delete', path: normalized });
}

/**
 * Check if a file/directory exists (like `fs.promises.access`).
 * Throws ENOENT if it doesn't exist.
 */
async function access(targetPath: string): Promise<void> {
  await ensureDefaults();
  await pfs().stat(normalizePath(targetPath));
}

/**
 * Check whether a path exists. Convenience wrapper over access().
 */
async function exists(targetPath: string): Promise<boolean> {
  await ensureDefaults();
  try {
    await pfs().stat(normalizePath(targetPath));
    return true;
  } catch {
    return false;
  }
}

type WriteFileOpts = 'utf8' | { encoding?: 'utf8'; mode?: number; mtimeMs?: number };

/**
 * Write a file, automatically creating parent directories.
 * NOTE: This deviates from Node.js fs.promises.writeFile which throws ENOENT
 * when the parent directory doesn't exist. This is intentional for convenience.
 */
async function writeFile(
  filePath: string,
  data: string | Uint8Array,
  opts?: WriteFileOpts,
): Promise<void> {
  await ensureDefaults();
  filePath = normalizePath(filePath);
  const dir = parentDir(filePath);
  if (dir !== '/') {
    await mkdir(dir, { recursive: true });
  }
  const { mtimeMs, ...writeOptions } = typeof opts === 'object' ? opts : {};
  await pfs().writeFile(filePath, data, (typeof opts === 'string' ? opts : writeOptions) as FS.WriteFileOptions);
  if (mtimeMs !== undefined) {
    const modified = new Date(mtimeMs);
    await pfs().lutimes(filePath, modified, modified);
  }
  emitChange({ kind: 'write', path: filePath });
}

/**
 * Append data to a file (read + concatenate + write).
 * NOTE: Not atomic — concurrent appends to the same file may lose writes.
 */
async function appendFile(
  filePath: string,
  data: string,
  opts?: 'utf8' | { encoding?: 'utf8' },
): Promise<void> {
  await ensureDefaults();
  filePath = normalizePath(filePath);
  let existing = '';
  try {
    existing = (await pfs().readFile(filePath, 'utf8')) as string;
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
  }
  await writeFile(filePath, existing + data, opts);
}

/**
 * Copy a file from src to dest.
 */
async function copyFile(src: string, dest: string): Promise<void> {
  await ensureDefaults();
  src = normalizePath(src);
  dest = normalizePath(dest);
  const data = await pfs().readFile(src);
  await writeFile(dest, data as Uint8Array);
}

/**
 * 把 `src` 下全部常规文件复制到 `dest`（保留相对路径；`writeFile` 自动建父目录）。
 *
 * - `src` 不存在（ENOENT）视为空目录、直接返回——会话工作区是懒创建的（首次 writeFile
 *   才出现），调用方不必先探测。其它 stat 错误照常上抛，不吞成「不存在」；`src` 若是
 *   文件，`walkFiles` 会以 ENOTDIR 抛出。
 * - 只复制常规文件（沿用 {@link walkFiles} 的口径）：空子目录不会在 `dest` 重建。
 * - `dest` 已有的同名文件会被覆盖，其余文件保留（不是「替换整个目录」——需要那种语义
 *   的调用方自己先 rm）。
 */
async function copyDir(src: string, dest: string): Promise<void> {
  await ensureDefaults();
  src = normalizePath(src);
  dest = normalizePath(dest);
  try {
    await pfs().stat(src);
  } catch (e: any) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  for (const { relPath } of await walkFiles(src)) {
    await copyFile(`${src}/${relPath}`, `${dest}/${relPath}`);
  }
}

/** {@link walkFiles} 返回的一个常规文件条目。 */
export interface VfsFileEntry {
  /** 相对遍历根的 POSIX 路径，无前导斜杠。 */
  relPath: string;
  /** 规范化后的绝对 VFS 路径。 */
  absPath: string;
}

/**
 * 递归遍历 `rootPath`，返回其下所有常规文件。
 *
 * - symlink 经 `stat`（而非 `lstat`）解析：指向文件的链接算文件，指向目录的
 *   链接会被递归进去。用一个已访问目录集合避免对同一绝对路径重复递归。
 *   注意这是语法路径去重，并不能完全杜绝自引用 symlink 形成的死循环——此
 *   行为与改造前的 `zipDirectory` 一致，VFS 当前也不向用户暴露建链接的入口。
 * - 单个 entry 的 `stat` 失败（断链、竞态）会被跳过，一个坏条目不会让整次
 *   遍历失败；但根目录的 `readdir` 失败会向上抛出，与改造前一致（调用方需要
 *   据此区分「空目录」与「目录不存在」）。
 * - 只产出常规文件（`isFile()`）；目录与其它特殊节点会被遍历但不返回。
 */
async function walkFiles(rootPath: string): Promise<VfsFileEntry[]> {
  await ensureDefaults();
  const root = normalizePath(rootPath);
  const out: VfsFileEntry[] = [];
  const visited = new Set<string>([root]);

  async function recurse(dirAbs: string, relPrefix: string): Promise<void> {
    const names = await pfs().readdir(dirAbs);
    for (const name of names) {
      if (name === '.' || name === '..') continue;
      const childAbs = dirAbs === '/' ? `/${name}` : `${dirAbs}/${name}`;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let st: Awaited<ReturnType<FS.PromisifiedFS['stat']>>;
      try {
        st = await pfs().stat(childAbs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (visited.has(childAbs)) continue;
        visited.add(childAbs);
        await recurse(childAbs, rel);
      } else if (st.isFile()) {
        out.push({ relPath: rel, absPath: childAbs });
      }
    }
  }

  await recurse(root, '');
  return out;
}

// ─── Public API (fs/promises-like) ───

// 检查与写入共享一条变更队列，跨扩展页面也不能在两步间替换目标。
let pendingMutation: Promise<unknown> = Promise.resolve();

async function serializeMutation<T>(mutate: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks) return navigator.locks.request('cebian:vfs-mutation', mutate);
  const result = pendingMutation.then(mutate);
  pendingMutation = result.catch(() => undefined);
  return result;
}

export interface VfsDirectoryIdentity {
  ino: number;
  mtimeMs: number;
}

/** 调用方持有变更锁，逐级拒绝 symlink，防止操作经过被替换的祖先目录。 */
async function statRealDirectory(path: string) {
  const fs = pfs();
  if (path === '/') return fs.lstat(path);
  let current = '';
  for (const segment of path.slice(1).split('/')) {
    current += '/' + segment;
    const stat = await fs.lstat(current);
    if (!stat.isDirectory()) {
      throw Object.assign(new Error(`Not a VFS directory: ${current}`), { code: 'ENOTDIR' });
    }
    if (current === path) return stat;
  }
  throw new Error(`Invalid VFS directory: ${path}`);
}

function identifyDirectory(path: string, createUploadsRoot = false): Promise<VfsDirectoryIdentity> {
  return serializeMutation(async () => {
    await ensureDefaults();
    if (createUploadsRoot && path === UPLOADS_ROOT) {
      try {
        await pfs().mkdir(path);
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
      }
    }
    const { ino, mtimeMs } = await statRealDirectory(normalizePath(path));
    return createUploadsRoot ? trackIdentity(path, { ino, mtimeMs }) : { ino, mtimeMs };
  });
}

async function readDirectoryEntries(path: string) {
  return serializeMutation(async () => {
    await ensureDefaults();
    const directory = normalizePath(path);
    await statRealDirectory(directory);
    const names = await pfs().readdir(directory);
    const prefix = directory === '/' ? '' : directory;
    const entries = await Promise.all(names.filter(name => name && name !== '.' && name !== '..' && !name.includes('/')).map(async name => {
      const path = prefix + '/' + name;
      try {
        const stat = await pfs().lstat(path);
        return { path, stat };
      } catch {
        // 不可访问的单项不影响该目录的其余条目。
        return undefined;
      }
    }));
    return entries.filter(entry => entry !== undefined);
  });
}

async function availableName(parent: string, name: string, isDirectory: boolean, preferred = name) {
  const dot = isDirectory ? -1 : name.lastIndexOf('.');
  const split = dot > 0 && dot < name.length - 1 ? dot : name.length;
  let candidate = preferred;
  for (let suffix = 2; ; suffix++) {
    try {
      // 断开的 symlink 仍占用名称。
      await pfs().lstat(`${parent}/${candidate}`);
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
      return candidate;
    }
    candidate = `${name.slice(0, split)} (${suffix})${name.slice(split)}`;
  }
}

// LightningFS 删除后可立即复用 inode 和毫秒时间戳。仅在确认快照存活期间追踪替换事件。
const inspected = new Map<string, WeakRef<object>>();
const generations = new WeakMap<object, object>();
const released = new FinalizationRegistry<string>(path => {
  if (!inspected.get(path)?.deref()) inspected.delete(path);
});

onChange(event => {
  if (event.kind === 'write') {
    if (!event.metadataOnly) inspected.delete(event.path);
    return;
  }
  const paths = event.kind === 'rename' ? [event.oldPath, event.path] : [event.path];
  for (const key of inspected.keys()) {
    if (paths.some(path => key === path || key.startsWith(path + '/'))) inspected.delete(key);
  }
});

function trackIdentity<T extends VfsDirectoryIdentity>(path: string, identity: T) {
  let generation = inspected.get(path)?.deref();
  if (!generation) {
    generation = {};
    inspected.set(path, new WeakRef(generation));
    released.register(generation, path);
  }
  generations.set(identity, generation);
  return Object.freeze(identity);
}

function wasReplaced(path: string, identity: VfsDirectoryIdentity) {
  const generation = generations.get(identity);
  return generation && inspected.get(path)?.deref() !== generation;
}

async function identifyFile(path: string) {
  const stat = await pfs().lstat(path);
  if (!stat.isFile()) return;
  const bytes = await pfs().readFile(path);
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return { ino: stat.ino, mtimeMs: stat.mtimeMs, digest: new Uint8Array(digest).join('.') };
}

function inspectEntry(parent: string, name: string, isDirectory: boolean) {
  return serializeMutation(async () => {
    // 预览可能被取消，跳过默认目录初始化。
    const directory = await statRealDirectory(parent).catch(error => {
      if (parent !== UPLOADS_ROOT || error.code !== 'ENOENT') throw error;
    });
    const path = `${parent}/${name}`;
    const suggestion = directory ? await availableName(parent, name, isDirectory) : name;
    const file = !isDirectory && suggestion !== name ? await identifyFile(path) : undefined;
    return {
      path, parent, name, suggestion, isDirectory, canOverwrite: !!file,
      file: file && trackIdentity(path, file),
      directory: directory ? trackIdentity(parent, { ino: directory.ino, mtimeMs: directory.mtimeMs }) : undefined,
    };
  });
}

export class VfsTargetChanged extends Error {
  constructor(path: string) {
    super(`The upload target has changed: ${path}`);
  }
}

async function checkDirectory(path: string, identity: VfsDirectoryIdentity) {
  const stat = await statRealDirectory(path).catch(error => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new VfsTargetChanged(path);
    throw error;
  });
  if (wasReplaced(path, identity) || stat.ino !== identity.ino || stat.mtimeMs !== identity.mtimeMs) throw new VfsTargetChanged(path);
}

function replaceRegularFile(target: Awaited<ReturnType<typeof inspectEntry>>, data: Uint8Array) {
  return serializeMutation(async () => {
    const { path, directory, file } = target;
    const parent = parentDir(path);
    if (!directory || !file || !generations.has(file) || !generations.has(directory)) throw new VfsTargetChanged(path);
    await checkDirectory(parent, directory);
    const current = await identifyFile(path).catch(error => {
      if (error.code === 'ENOENT') throw new VfsTargetChanged(path);
      throw error;
    });
    if (wasReplaced(path, file) || !current || current.ino !== file.ino ||
      current.mtimeMs !== file.mtimeMs || current.digest !== file.digest) {
      throw new VfsTargetChanged(path);
    }
    const identity = await store.replace(path, file.ino, data);
    emitChange({ kind: 'write', path });
    return { path, ino: identity.ino, identity: trackIdentity(path, identity) };
  });
}

/** 在已确认的目录下独占创建一个子项，返回冲突编号后的路径。 */
async function createUniqueEntry(
  parent: string,
  name: string,
  parentIdentity: VfsDirectoryIdentity,
  data?: Uint8Array,
  originalName = name,
) {
  if ([name, originalName].some(value => !isSafeRelPath(value) || value.includes('/'))) {
    throw new Error('Invalid VFS entry name.');
  }
  return serializeMutation(async () => {
    await ensureDefaults();
    parent = normalizePath(parent);
    await checkDirectory(parent, parentIdentity);
    const fs = pfs();
    const prefix = parent === '/' ? '' : parent;
    const candidate = `${prefix}/${await availableName(prefix, originalName, data === undefined, name)}`;
    if (data === undefined) {
      await fs.mkdir(candidate);
    } else {
      await fs.writeFile(candidate, data);
    }
    const { ino, mtimeMs } = await fs.lstat(candidate);
    try {
      // LightningFS 延迟保存目录索引，需要在广播成功前显式落盘。
      await fs.flush();
    } catch (error) {
      if (data === undefined) await fs.rmdir(candidate);
      else await fs.unlink(candidate);
      throw error;
    }
    emitChange({ kind: 'write', path: candidate });
    return { path: candidate, ino, identity: trackIdentity(candidate, { ino, mtimeMs }) };
  });
}

interface SavedEntry {
  path: string;
  identity: VfsDirectoryIdentity;
  isDirectory: boolean;
}

/** 在同一变更锁内校验和提交来源，避免校验后原路径被复用。回调只能操作外部索引。 */
function withCurrentEntries<T extends SavedEntry>(entries: T[], commit: (current: T[]) => Promise<void>) {
  return serializeMutation(async () => {
    const current: T[] = [];
    const parents = new Set<string>();
    for (const entry of entries) {
      const { path, identity, isDirectory } = entry;
      if (wasReplaced(path, identity)) continue;
      try {
        const parent = parentDir(path);
        if (!parents.has(parent)) {
          await statRealDirectory(parent);
          parents.add(parent);
        }
        const stat = await pfs().lstat(path);
        if (stat.ino === identity.ino && stat.mtimeMs === identity.mtimeMs &&
          (isDirectory ? stat.isDirectory() : stat.isFile())) current.push(entry);
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as { code: string }).code)) throw error;
      }
    }
    return commit(current);
  });
}

// Typed wrappers instead of .bind() to preserve overload signatures
export const vfs = {
  async flush(): Promise<void> {
    await ensureDefaults();
    await pfs().flush();
  },
  // Check the complete path and copy its bytes under the same mutation lock.
  async readRegularFile(path: string, maxBytes: number) {
    return serializeMutation(async () => {
      await ensureDefaults();
      const full = normalizePath(path);
      await statRealDirectory(full.slice(0, full.lastIndexOf('/')) || '/');
      const stat = await pfs().lstat(full);
      if (!stat.isFile() || stat.size > maxBytes) throw new Error(`Unavailable file: ${full}`);
      return pfs().readFile(full);
    });
  },
  async readFile(path: string, opts?: 'utf8' | { encoding?: 'utf8' }) {
    await ensureDefaults();
    return pfs().readFile(normalizePath(path), opts);
  },
  async readdir(path: string) {
    await ensureDefaults();
    return pfs().readdir(normalizePath(path));
  },
  async stat(path: string) {
    await ensureDefaults();
    return pfs().stat(normalizePath(path));
  },
  async lstat(path: string) {
    await ensureDefaults();
    return pfs().lstat(normalizePath(path));
  },
  async rename(oldPath: string, newPath: string, check?: () => Promise<void>) {
    return serializeMutation(async () => {
      await check?.();
      await ensureDefaults();
      const oldNorm = normalizePath(oldPath);
      const newNorm = normalizePath(newPath);
      await pfs().rename(oldNorm, newNorm);
      emitChange({ kind: 'rename', path: newNorm, oldPath: oldNorm });
    });
  },
  async symlink(target: string, path: string) {
    return serializeMutation(async () => {
      await ensureDefaults();
      return pfs().symlink(target, normalizePath(path));
    });
  },
  async readlink(path: string) {
    await ensureDefaults();
    return pfs().readlink(normalizePath(path));
  },
  async unlink(path: string, check?: () => Promise<void>) {
    return serializeMutation(async () => {
      await check?.();
      await ensureDefaults();
      const normalized = normalizePath(path);
      await pfs().unlink(normalized);
      emitChange({ kind: 'delete', path: normalized });
    });
  },
  async rmdir(path: string) {
    return serializeMutation(async () => {
      await ensureDefaults();
      const normalized = normalizePath(path);
      await pfs().rmdir(normalized);
      emitChange({ kind: 'delete', path: normalized });
    });
  },
  async du(path: string) {
    await ensureDefaults();
    return pfs().du(normalizePath(path));
  },

  // Enhanced / polyfilled
  mkdir(path: string, opts?: Parameters<typeof mkdir>[1], check?: () => Promise<void>) {
    return serializeMutation(async () => {
      await check?.();
      return mkdir(path, opts);
    });
  },
  writeFile(path: string, data: string | Uint8Array, opts?: WriteFileOpts, check?: () => Promise<void>) {
    return serializeMutation(async () => {
      await check?.();
      return writeFile(path, data, opts);
    });
  },
  rm(path: string, opts?: Parameters<typeof rm>[1], check?: () => Promise<void>) {
    return serializeMutation(async () => {
      await check?.();
      return rm(path, opts);
    });
  },
  access,
  exists,
  appendFile: (...args: Parameters<typeof appendFile>) => serializeMutation(() => appendFile(...args)),
  copyFile: (...args: Parameters<typeof copyFile>) => serializeMutation(() => copyFile(...args)),
  copyDir: (...args: Parameters<typeof copyDir>) => serializeMutation(() => copyDir(...args)),
  identifyDirectory,
  inspectEntry,
  withCurrentEntries,
  replaceRegularFile,
  readDirectoryEntries,
  createUniqueEntry,
  walkFiles,
  notifyMetadataChange(path: string) {
    emitChange({ kind: 'write', path: normalizePath(path), metadataOnly: true });
  },
  onChange,
};
