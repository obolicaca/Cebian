// ─── VFS paths & shared path boundary guards ───

import { isValidSessionId } from '@/lib/utils';

/** Absolute VFS base path for Cebian user config. */
const CEBIAN_HOME = '/home/user/.cebian';

/** 各会话工作区目录的公共父目录（`/workspaces/{sessionId}/`）。是 VFS 的结构性
 *  根之一——作单一事实源，供 vfs 的受保护根清单与备份布局共用。 */
const WORKSPACES_ROOT = '/workspaces';

/** 本地上传文件的结构性根目录。 */
const UPLOADS_ROOT = '/uploads';

/** Tilde-prefixed path to prompts directory (used by scanner / agent). */
const CEBIAN_PROMPTS_DIR = '~/.cebian/prompts';

/** Tilde-prefixed path to skills directory (used by scanner / agent). */
const CEBIAN_SKILLS_DIR = '~/.cebian/skills';

/** 记忆系统根目录的 tilde 路径（scanner / agent / 设置页共用）。 */
const CEBIAN_MEMORIES_DIR = '~/.cebian/memories';

/** 记忆整理的 staging 副本目录：整理 agent 只在此操作，live 不受影响（见整理事务设计）。 */
const CEBIAN_MEMORIES_STAGING_DIR = '~/.cebian/.memories-organizing';

/** 整理提交的「committing」标记文件：存在 = 上次崩在「staging→live 替换」中途，启动时幂等重做。 */
const CEBIAN_MEMORIES_COMMIT_MARKER = '~/.cebian/.memories-committing';

/** Standard entry file for a skill package. */
const SKILL_ENTRY_FILE = 'SKILL.md';

/** 会话上下文归档子目录名（点号开头，与普通产出物隔离，随会话删除/分叉自动清理或继承）。 */
const CONTEXT_ARCHIVE_DIR = '.context-archive';

/** 虚拟 Shell 超长输出自动溢写子目录名（点号开头，与普通产出物隔离，随会话删除自动清理）。 */
const SHELL_OUTPUTS_DIR = '.shell-outputs';

/** 原型链污染关键字集合：禁止出现在任何受控路径段或方法名中。 */
const FORBIDDEN_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * 规范化虚拟路径：展开 `~` / `~/` 到 `/home/user`，归约 `.` / `..`，
 * 合并多余斜杠，去掉尾斜杠，确保返回以 `/` 开头的绝对路径。
 */
function normalizePath(p: string): string {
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

/** 某个会话的工作区目录（`/workspaces/{sessionId}`）。会话删除 / 分叉 / 备份采集
 *  共用，避免各处手拼路径漂移。 */
function workspaceRootForSession(sessionId: string): string {
  return `${WORKSPACES_ROOT}/${sessionId}`;
}

/** 某个会话的上下文无损归档目录（`/workspaces/{sessionId}/.context-archive`）。 */
function contextArchiveDirForSession(sessionId: string): string {
  return `${workspaceRootForSession(sessionId)}/${CONTEXT_ARCHIVE_DIR}`;
}

/** 判断规范化后的 VFS 路径是否落在任意会话的上下文归档目录内（资料库据此过滤内部归档）。 */
function isContextArchivePath(path: string): boolean {
  const norm = normalizePath(path);
  if (!norm.startsWith(`${WORKSPACES_ROOT}/`)) return false;
  const parts = norm.split('/');
  return parts[3] === CONTEXT_ARCHIVE_DIR;
}

/** 某个会话的 Shell 输出溢写目录（`/workspaces/{sessionId}/.shell-outputs`）。 */
function shellOutputsDirForSession(sessionId: string): string {
  return `${workspaceRootForSession(sessionId)}/${SHELL_OUTPUTS_DIR}`;
}

/** 判断规范化后的 VFS 路径是否落在任意会话的 Shell 溢写输出目录内（资料库据此过滤内部日志）。 */
function isShellOutputsPath(path: string): boolean {
  const norm = normalizePath(path);
  if (!norm.startsWith(`${WORKSPACES_ROOT}/`)) return false;
  const parts = norm.split('/');
  return parts[3] === SHELL_OUTPUTS_DIR;
}

/** 判断 `targetPath` 规范化后是否位于 `rootPath` 目录本身或其子孙路径内。 */
function isWithinPath(targetPath: string, rootPath: string): boolean {
  if (targetPath.includes('\0') || rootPath.includes('\0')) return false;
  const target = normalizePath(targetPath);
  const root = normalizePath(rootPath);
  if (root === '/') return true;
  return target === root || target.startsWith(`${root}/`);
}

/** 判断路径（或单个路径段）是否包含原型链污染敏感段（`__proto__` / `constructor` / `prototype`）。 */
function hasForbiddenPathSegment(path: string): boolean {
  if (!path) return false;
  return path.split(/[\\/]/).some((segment) => FORBIDDEN_PATH_SEGMENTS.has(segment));
}

/** 判断路径是否命中 Cebian 全局受保护目录 `~/.cebian`（含 memories / skills / prompts 等子目录）。 */
function isProtectedCebianPath(path: string): boolean {
  if (path.includes('\0')) return false;
  return isWithinPath(path, CEBIAN_HOME);
}

/**
 * 判断路径是否属于指定会话的工作区。
 *
 * 默认仅匹配工作区内部子路径（`/workspaces/{sessionId}/...`，与审批策略保持一致，避免将工作区根目录本身视作普通文件编辑）；
 * 传入 `{ allowRoot: true }` 时同时允许工作区根目录本身。
 */
function isWorkspacePathForSession(
  path: string,
  sessionId?: string,
  options?: { allowRoot?: boolean },
): boolean {
  if (!sessionId || !isValidSessionId(sessionId)) return false;
  if (path.includes('\0') || hasForbiddenPathSegment(path)) return false;
  const norm = normalizePath(path);
  const root = workspaceRootForSession(sessionId);
  if (options?.allowRoot && norm === root) return true;
  return norm.startsWith(`${root}/`);
}

/** 检查从 `initialDepth` 出发按段遍历时，是否存在 `..` 弹出根边界（深度跌破 0）的越界穿越。 */
function escapesRootDuringTraversal(rawSegments: string[], initialDepth: number): boolean {
  let depth = initialDepth;
  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      depth -= 1;
      if (depth < 0) return true;
      continue;
    }
    depth += 1;
  }
  return false;
}

/**
 * 逐段检查 `rawPath` 是否通过 `..` 越出（或在进入前穿过）`root` 边界
 * （同时拦截 `/workspaces/<sid>/../<sid>/a`、`/workspaces/<other>/../<sid>/a`、
 * `~/.cebian/../../../workspaces/<sid>/a` 等绕出/绕回变体）。
 */
function escapesRootViaDotDot(rawPath: string, root: string, baseDepth = 0): boolean {
  const isAbsolute = rawPath.startsWith('/') || rawPath === '~' || rawPath.startsWith('~/');
  if (!isAbsolute) {
    return escapesRootDuringTraversal(rawPath.split('/'), baseDepth);
  }
  const normRoot = normalizePath(root);
  const expanded = rawPath === '~'
    ? '/home/user'
    : rawPath.startsWith('~/')
      ? `/home/user/${rawPath.slice(2)}`
      : rawPath;
  const resolved: string[] = [];
  let enteredRoot = normRoot === '/';
  for (const segment of expanded.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (!enteredRoot) return true;
      resolved.pop();
    } else {
      resolved.push(segment);
    }
    const current = '/' + resolved.join('/');
    if (current === normRoot) {
      enteredRoot = true;
    } else if (enteredRoot && normRoot !== '/' && !current.startsWith(`${normRoot}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * 将相对或绝对路径解析为指定会话工作区内的规范绝对路径。
 *
 * 拒绝非法 `sessionId`、`NUL` 字节、原型链污染段、`~` 越界、中间 `..` 弹出工作区根、
 * 以及任何落在 `/workspaces/{sessionId}` 之外的目标路径。
 */
function resolveSessionWorkspacePath(
  sessionId: string,
  rawPath: string,
  baseDir?: string,
): string {
  if (!isValidSessionId(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}`);
  }
  if (typeof rawPath !== 'string') {
    throw new Error('Workspace path must be a string.');
  }
  if (rawPath.includes('\0') || hasForbiddenPathSegment(rawPath)) {
    throw new Error(`Invalid workspace path: ${rawPath}`);
  }
  if (rawPath.startsWith('~\\')) {
    throw new Error(`Path escapes session workspace: ${rawPath}`);
  }

  const workspaceRoot = workspaceRootForSession(sessionId);
  let effectiveBase = workspaceRoot;

  if (baseDir !== undefined && baseDir !== '') {
    if (baseDir.includes('\0') || hasForbiddenPathSegment(baseDir) || baseDir.startsWith('~\\')) {
      throw new Error(`Invalid workspace base directory: ${baseDir}`);
    }
    if (escapesRootViaDotDot(baseDir, workspaceRoot, 0)) {
      throw new Error(`Base directory escapes session workspace: ${baseDir}`);
    }
    const baseIsAbsolute = baseDir.startsWith('/') || baseDir === '~' || baseDir.startsWith('~/');
    effectiveBase = baseIsAbsolute ? normalizePath(baseDir) : normalizePath(`${workspaceRoot}/${baseDir}`);
    if (!isWithinPath(effectiveBase, workspaceRoot) || hasForbiddenPathSegment(effectiveBase)) {
      throw new Error(`Base directory escapes session workspace: ${baseDir}`);
    }
  }

  const baseDepth = effectiveBase === workspaceRoot
    ? 0
    : effectiveBase.slice(workspaceRoot.length + 1).split('/').length;

  if (escapesRootViaDotDot(rawPath, workspaceRoot, baseDepth)) {
    throw new Error(`Path escapes session workspace: ${rawPath}`);
  }

  let candidate: string;
  if (rawPath === '' || rawPath === '.') {
    candidate = effectiveBase;
  } else if (rawPath.startsWith('/') || rawPath === '~' || rawPath.startsWith('~/')) {
    candidate = normalizePath(rawPath);
  } else {
    candidate = normalizePath(`${effectiveBase}/${rawPath}`);
  }

  if (!isWithinPath(candidate, workspaceRoot) || hasForbiddenPathSegment(candidate)) {
    throw new Error(`Path escapes session workspace: ${rawPath}`);
  }
  return candidate;
}

/** VFS 系统初始目录：全局读写模式下允许在其内部读写，但目录节点本身禁止删除、改名、覆盖或改权限。 */
const SYSTEM_VFS_DIRS: readonly string[] = [
  '/',
  '/home',
  '/home/user',
  CEBIAN_HOME,
  `${CEBIAN_HOME}/skills`,
  `${CEBIAN_HOME}/prompts`,
  `${CEBIAN_HOME}/memories`,
  WORKSPACES_ROOT,
  UPLOADS_ROOT,
  '/tmp',
];

/**
 * 判断路径是否为不可删除 / 改名的系统路径：系统初始目录，或任一会话工作区根目录
 * （`/workspaces/{sessionId}`，由会话生命周期管理）。仅匹配路径本身，不含其子孙。
 */
function isSystemVfsPath(path: string): boolean {
  if (path.includes('\0')) return true;
  const norm = normalizePath(path);
  if (SYSTEM_VFS_DIRS.includes(norm)) return true;
  if (norm.startsWith(`${WORKSPACES_ROOT}/`)) {
    const rest = norm.slice(WORKSPACES_ROOT.length + 1);
    return !rest.includes('/') && isValidSessionId(rest);
  }
  return false;
}

/** 本扩展 VFS 预览页的基础地址（不含 hash）。扩展身份缺失或 chrome.runtime 不可用时返回 undefined。 */
function vfsPageUrl(): string | undefined {
  try {
    return chrome.runtime.id ? chrome.runtime.getURL('/vfs.html') : undefined;
  } catch {
    return undefined;
  }
}

/** 是否本扩展 VFS 预览页 URL（文件 / 目录 / 附件快照均算）。跨票共用的单一判定处。 */
function isVfsPageUrl(url: string | undefined): boolean {
  const page = vfsPageUrl();
  // 启动参数（?terminal=1&cmd=...）在首屏消费后会被清理，但消费前也是合法 VFS 页。
  return !!page && !!url && url.split(/[?#]/, 1)[0] === page;
}

/**
 * 生成指向某个 VFS 路径的预览页地址。hash 整串 `encodeURIComponent`（与 vfs 页内导航一致），
 * 额外转义圆括号避免破坏 Markdown 链接语法（与工具产物链接的 `fileOutputHash` 同规则）。
 */
function vfsFileUrl(path: string): string | undefined {
  const page = vfsPageUrl();
  if (!page) return undefined;
  const normalized = normalizePath(path);
  // 根目录与页内 navigateTo('/') 一致地用空 hash，避免同一页面出现两种 URL 形态。
  const hash = normalized === '/' ? '' : encodeURIComponent(normalized).replace(/[()]/gu, character => character === '(' ? '%28' : '%29');
  return `${page}#${hash}`;
}

/**
 * 从本扩展 VFS 预览页 URL 解析出规范化 VFS 路径；非本扩展 / 非 vfs 页 / 附件快照页
 * （`#attachment=`）返回 undefined。目录无法从 URL 预判，同样返回路径，由调用方 stat 判定。
 * 畸形 % 编码与 vfs 页首屏一致地回落根目录，避免抛错。
 */
function vfsPathFromUrl(url: string): string | undefined {
  if (!isVfsPageUrl(url)) return undefined;
  let hash: string;
  try {
    hash = new URL(url).hash.slice(1);
  } catch {
    return undefined;
  }
  if (hash.startsWith('attachment=')) return undefined;
  try {
    return normalizePath(decodeURIComponent(hash) || '/');
  } catch {
    return '/';
  }
}

/** 规范化路径的最后一段（文件或目录名），根目录返回空串。用于引用标题等展示场景。 */
function vfsFileName(path: string): string {
  return normalizePath(path).split('/').pop() ?? '';
}

/** 本扩展 VFS 页的实时地址：`location.href`（含当前文件 hash）。非 VFS 上下文返回 undefined。
 *  页内 hash 路由不更新 `sender.url`（Chrome 只记文档加载时的地址）也不触发
 *  `tabs.onUpdated`，跨上下文校验当前文件路径必须经发送方显式携带。 */
function vfsLiveUrl(): string | undefined {
  try {
    return isVfsPageUrl(location.href) ? location.href : undefined;
  } catch {
    return undefined;
  }
}

export {
  CEBIAN_HOME,
  CEBIAN_MEMORIES_COMMIT_MARKER,
  CEBIAN_MEMORIES_DIR,
  CEBIAN_MEMORIES_STAGING_DIR,
  CEBIAN_PROMPTS_DIR,
  CEBIAN_SKILLS_DIR,
  CONTEXT_ARCHIVE_DIR,
  SHELL_OUTPUTS_DIR,
  SKILL_ENTRY_FILE,
  UPLOADS_ROOT,
  WORKSPACES_ROOT,
  contextArchiveDirForSession,
  escapesRootViaDotDot,
  hasForbiddenPathSegment,
  isContextArchivePath,
  isProtectedCebianPath,
  isShellOutputsPath,
  isSystemVfsPath,
  isVfsPageUrl,
  isWithinPath,
  isWorkspacePathForSession,
  normalizePath,
  resolveSessionWorkspacePath,
  shellOutputsDirForSession,
  vfsFileName,
  vfsFileUrl,
  vfsLiveUrl,
  vfsPathFromUrl,
  workspaceRootForSession,
};
