// VFS 工作区终端的 Tab 路径自动补全辅助模块（不依赖 just-bash）。
//
// 纯函数 `completeTerminalPath` 负责词法切分光标处路径令牌、严格把目录解析锁在
// `workspaceRoot` 内（拒绝 `..` / `~` / 跨会话 / 受保护根越界）、计算单命中自动补全或
// 多命中公共前缀 + 候选清单，并妥善转义空格与 Shell 特殊字符。

import { vfs } from '@/lib/persistence/vfs';
import {
  escapesRootViaDotDot,
  hasForbiddenPathSegment,
  isWithinPath,
  normalizePath,
} from '@/lib/persistence/vfs-paths';

interface TerminalDirEntry {
  name: string;
  isDir: boolean;
}

type TerminalDirLister = (dir: string) => Promise<TerminalDirEntry[]>;

interface TerminalCompletionResult {
  /** 补全后的完整输入串（无改动时等于原 `input`）。 */
  nextInput: string;
  /** 补全后的光标位置。 */
  nextCursor: number;
  /** 多命中时供终端展示的候选名列表（目录带尾部 `/`）；单命中或无命中为空数组。 */
  candidates: string[];
  /** 本次补全是否修改了输入内容。 */
  applied: boolean;
}

type TokenQuoteStyle = 'none' | 'single' | 'double';

interface CursorToken {
  start: number;
  rawValue: string;
  quote: TokenQuoteStyle;
}

const SHELL_BREAK_CHARS = new Set([' ', '\t', '\r', '\n', '|', '&', ';', '(', ')', '<', '>']);
const UNQUOTED_ESCAPE_RE = /([\s'"\\$`!*?[\](){}|&;<>#~])/g;
const DOUBLE_QUOTE_ESCAPE_RE = /(["\\$`])/g;

/** 从 `input[0..cursor]` 词法扫描光标所在的当前路径令牌（支持单引号、双引号与反斜杠转义）。 */
function extractTokenAtCursor(input: string, cursor: number): CursorToken {
  let tokenStart = 0;
  let quote: TokenQuoteStyle = 'none';
  let value = '';
  let inToken = false;

  for (let i = 0; i < cursor; i++) {
    const ch = input[i];

    if (quote === 'single') {
      if (ch === '\'') {
        quote = 'none';
      } else {
        value += ch;
      }
      continue;
    }

    if (quote === 'double') {
      if (ch === '\\' && i + 1 < cursor) {
        const next = input[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          value += next;
          i += 1;
          continue;
        }
      }
      if (ch === '"') {
        quote = 'none';
      } else {
        value += ch;
      }
      continue;
    }

    // 非引号上下文
    if (SHELL_BREAK_CHARS.has(ch)) {
      inToken = false;
      value = '';
      tokenStart = i + 1;
      continue;
    }

    if (!inToken) {
      inToken = true;
      tokenStart = i;
      value = '';
    }

    if (ch === '\'') {
      quote = 'single';
      continue;
    }
    if (ch === '"') {
      quote = 'double';
      continue;
    }
    if (ch === '\\' && i + 1 < cursor) {
      value += input[i + 1];
      i += 1;
      continue;
    }
    value += ch;
  }

  return {
    start: inToken ? tokenStart : cursor,
    rawValue: inToken ? value : '',
    quote: inToken ? quote : 'none',
  };
}

/** 计算字符串数组的逐字符最长公共前缀。 */
function longestCommonPrefix(items: readonly string[]): string {
  if (items.length === 0) return '';
  let prefix = items[0];
  for (let i = 1; i < items.length; i++) {
    const current = items[i];
    let j = 0;
    const limit = Math.min(prefix.length, current.length);
    while (j < limit && prefix.charCodeAt(j) === current.charCodeAt(j)) {
      j += 1;
    }
    prefix = prefix.slice(0, j);
    if (prefix.length === 0) break;
  }
  return prefix;
}

/** 按原始引号风格把补全后的路径格式化回合法 Shell 令牌。 */
function formatCompletedToken(
  rawPath: string,
  quote: TokenQuoteStyle,
  closeQuote: boolean,
): string {
  if (quote === 'single') {
    const escaped = rawPath.replace(/'/g, "'\\''");
    return closeQuote ? `'${escaped}'` : `'${escaped}`;
  }
  if (quote === 'double') {
    const escaped = rawPath.replace(DOUBLE_QUOTE_ESCAPE_RE, '\\$1');
    return closeQuote ? `"${escaped}"` : `"${escaped}`;
  }
  return rawPath.replace(UNQUOTED_ESCAPE_RE, '\\$1');
}

/**
 * 在严格工作区边界内解析待列举目录：
 * 拒绝 NUL 字节、原型链敏感段、`~` 展开以及任何超出 `workspaceRoot` 的绝对或 `..` 路径。
 */
function resolveCompletionDir(
  dirPrefix: string,
  workspaceRoot: string,
  currentCwd: string,
): string | null {
  if (!workspaceRoot || workspaceRoot.includes('\0') || hasForbiddenPathSegment(workspaceRoot)) {
    return null;
  }
  const normRoot = normalizePath(workspaceRoot);
  if (normRoot === '/') return null;

  const normCwd =
    currentCwd && !currentCwd.includes('\0') && !hasForbiddenPathSegment(currentCwd)
      ? normalizePath(currentCwd)
      : normRoot;
  const effectiveBase = isWithinPath(normCwd, normRoot) ? normCwd : normRoot;

  if (dirPrefix === '') {
    return effectiveBase;
  }
  if (
    dirPrefix.includes('\0')
    || hasForbiddenPathSegment(dirPrefix)
    || dirPrefix === '~'
    || dirPrefix.startsWith('~/')
    || dirPrefix.startsWith('~\\')
  ) {
    return null;
  }

  const baseDepth = effectiveBase === normRoot
    ? 0
    : effectiveBase.slice(normRoot.length + 1).split('/').length;

  if (dirPrefix.startsWith('/')) {
    if (escapesRootViaDotDot(dirPrefix, normRoot, 0)) return null;
    const candidate = normalizePath(dirPrefix);
    return isWithinPath(candidate, normRoot) ? candidate : null;
  }

  if (escapesRootViaDotDot(dirPrefix, normRoot, baseDepth)) return null;
  const candidate = normalizePath(`${effectiveBase}/${dirPrefix}`);
  return isWithinPath(candidate, normRoot) ? candidate : null;
}

/**
 * 对终端输入框中光标处的路径令牌执行 Tab 补全。
 *
 * - 越界路径（`..` 逃逸、`~/.cebian/`、其他会话路径）直接返回无改动，不调用 `listDir`；
 * - 隐藏项（`.` 开头）仅在用户输入的前缀以 `.` 开头时纳入候选；
 * - 单命中文件自动追加尾空格（若光标后非空白）；单命中目录追加 `/` 便于继续按 Tab 下钻；
 * - 多命中时自动补齐最长公共前缀，并返回完整候选清单供 UI 展示。
 */
async function completeTerminalPath(
  input: string,
  cursorPos: number,
  workspaceRoot: string,
  currentCwd: string,
  listDir: TerminalDirLister,
): Promise<TerminalCompletionResult> {
  const clampedCursor = Math.max(0, Math.min(cursorPos, input.length));
  const unchanged: TerminalCompletionResult = {
    nextInput: input,
    nextCursor: clampedCursor,
    candidates: [],
    applied: false,
  };

  const token = extractTokenAtCursor(input, clampedCursor);
  if (token.rawValue.includes('\0') || hasForbiddenPathSegment(token.rawValue)) {
    return unchanged;
  }
  if (token.rawValue === '~' || token.rawValue.startsWith('~/') || token.rawValue.startsWith('~\\')) {
    return unchanged;
  }

  const lastSlash = token.rawValue.lastIndexOf('/');
  const dirPrefix = lastSlash >= 0 ? token.rawValue.slice(0, lastSlash + 1) : '';
  const entryPrefix = lastSlash >= 0 ? token.rawValue.slice(lastSlash + 1) : token.rawValue;

  const targetDir = resolveCompletionDir(dirPrefix, workspaceRoot, currentCwd);
  if (!targetDir) return unchanged;

  let entries: TerminalDirEntry[];
  try {
    entries = await listDir(targetDir);
  } catch {
    return unchanged;
  }

  const includeHidden = entryPrefix.startsWith('.');
  const matches = entries
    .filter((entry) => {
      if (!entry.name || entry.name === '.' || entry.name === '..') return false;
      if (entry.name.includes('\0') || hasForbiddenPathSegment(entry.name)) return false;
      if (!includeHidden && entry.name.startsWith('.')) return false;
      return entry.name.startsWith(entryPrefix);
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  if (matches.length === 0) {
    return unchanged;
  }

  const before = input.slice(0, token.start);
  const after = input.slice(clampedCursor);

  if (matches.length === 1) {
    const only = matches[0];
    const completedRaw = `${dirPrefix}${only.name}${only.isDir ? '/' : ''}`;
    const closingQuoteChar = token.quote === 'double' ? '"' : token.quote === 'single' ? '\'' : '';
    const hasTrailingClosingQuote =
      !only.isDir && closingQuoteChar !== '' && after.startsWith(closingQuoteChar);
    const remainingAfter = hasTrailingClosingQuote ? after.slice(1) : after;
    const formatted = formatCompletedToken(completedRaw, token.quote, !only.isDir);
    const needsSpace = !only.isDir && (remainingAfter.length === 0 || !/\s/.test(remainingAfter[0]));
    const insertion = needsSpace ? `${formatted} ` : formatted;
    const nextInput = `${before}${insertion}${remainingAfter}`;
    const nextCursor = before.length + insertion.length;
    return {
      nextInput,
      nextCursor,
      candidates: [],
      applied: nextInput !== input || nextCursor !== clampedCursor,
    };
  }

  const candidates = matches.map((entry) => (entry.isDir ? `${entry.name}/` : entry.name));
  const lcp = longestCommonPrefix(matches.map((entry) => entry.name));
  if (lcp.length > entryPrefix.length) {
    const completedRaw = `${dirPrefix}${lcp}`;
    const formatted = formatCompletedToken(completedRaw, token.quote, false);
    const nextInput = `${before}${formatted}${after}`;
    const nextCursor = before.length + formatted.length;
    return {
      nextInput,
      nextCursor,
      candidates,
      applied: nextInput !== input || nextCursor !== clampedCursor,
    };
  }

  return {
    nextInput: input,
    nextCursor: clampedCursor,
    candidates,
    applied: false,
  };
}

/**
 * 生产环境目录列举器：通过 `vfs.readDirectoryEntries` 逐级校验真实目录（拒绝祖先与目标自身为符号链接，
 * 防止工作区内符号链接经 Tab 补全泄露 `~/.cebian` 或其他会话文件名），子项同样按 `lstat` 不跟随符号链接。
 */
async function listWorkspaceDirEntries(dir: string): Promise<TerminalDirEntry[]> {
  const entries = await vfs.readDirectoryEntries(dir);
  return entries.map(({ path: childPath, stat }) => {
    const slash = childPath.lastIndexOf('/');
    const name = slash >= 0 ? childPath.slice(slash + 1) : childPath;
    return {
      name,
      isDir: !stat.isSymbolicLink() && stat.isDirectory(),
    };
  });
}

// ─── 公开 API ───

export {
  completeTerminalPath,
  listWorkspaceDirEntries,
};
export type {
  TerminalCompletionResult,
  TerminalDirEntry,
  TerminalDirLister,
};
