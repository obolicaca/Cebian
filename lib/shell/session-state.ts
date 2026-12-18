// 虚拟 Shell 会话持久化上下文辅助逻辑（`cwd` 校验与 `export` 环境变量捕获/限额/过滤）。
//
// 职责：
// 1. 逐级 `lstat` 校验持久化工作目录必须是当前会话工作区内的真实目录（零符号链接祖先、绝不落入 `/tmp`）；
// 2. 基于 `just-bash` 官方 AST 解析顶层 `export` / `declare -x` / `export -n` / `set -a` / `PWD` 直接改写，
//    结合 `execResult.env` 精确捕获用户导出的环境变量增删改，同时隔离未导出局部变量与子 shell；
// 3. 严格过滤受保护/控制类环境变量与原型链敏感键，并强制实施 64 个变量 / 32 KiB UTF-8 字节上限。

import { vfs } from '@/lib/persistence/vfs';
import {
  escapesRootViaDotDot,
  hasForbiddenPathSegment,
  normalizePath,
} from '@/lib/persistence/vfs-paths';
import { parseShellAst, type ShellAst } from './engine';

type ScriptNode = ShellAst;
type StatementNode = ScriptNode['statements'][number];
type PipelineNode = StatementNode['pipelines'][number];
type CommandNode = PipelineNode['commands'][number];
type SimpleCommandNode = Extract<CommandNode, { type: 'SimpleCommand' }>;
type FunctionDefNode = Extract<CommandNode, { type: 'FunctionDef' }>;
type WordNode = NonNullable<SimpleCommandNode['name']>;
type WordPart = WordNode['parts'][number];

interface ShellEnvChangeAnalysis {
  /** 无条件执行的顶层导出变量集合。 */
  readonly exported: ReadonlySet<string>;
  /** 仅位于顶层末条语句纯 `&&` 链上的导出变量集合，仅当本次命令 `exitCode === 0` 时生效。 */
  readonly andChainExported: ReadonlySet<string>;
  /** 仅位于条件分支（`if` / `||` / 循环 / 非末条 `&&`）上的导出变量集合。 */
  readonly conditionalExported: ReadonlySet<string>;
  /** 本次命令中以非导出形式发生过局部赋值的变量集合（防止未执行的条件 `export` 误提升局部变量）。 */
  readonly locallyAssigned: ReadonlySet<string>;
  /** 无条件执行的顶层取消导出 / `unset` 变量集合。 */
  readonly unexported: ReadonlySet<string>;
  /** 仅位于顶层末条语句纯 `&&` 链上的取消导出 / `unset` 变量集合，仅当本次命令 `exitCode === 0` 时生效。 */
  readonly andChainUnexported: ReadonlySet<string>;
  readonly sawDynamicExport: boolean;
  readonly mutatedPwdDirectly: boolean;
}

type ExecCondition = 'unconditional' | 'andChain' | 'conditional';

const MAX_PERSISTED_ENV_VARS = 64;
const MAX_PERSISTED_ENV_BYTES = 32 * 1024;
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PWD_ARITH_MUTATION_RE =
  /\bPWD(?:\[[^\]]*\])?\s*(?:[+\-*/%&|^]=|<<=|>>=|=(?!=)|\+\+|--)|(?:\+\+|--)\s*PWD\b/;

/** 禁止持久化且不得被持久化变量覆写的受保护/控制类环境变量名（含原型链关键字）。 */
const BLOCKED_PERSISTED_ENV_KEYS: ReadonlySet<string> = new Set([
  'HOME',
  'CDPATH',
  'PATH',
  'PWD',
  'OLDPWD',
  'IFS',
  'ENV',
  'BASH_ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'PS1',
  'PS2',
  'PS4',
  'PROMPT_COMMAND',
  'TMPDIR',
  'USER',
  'SHELL',
  '_',
  'SHLVL',
  'RANDOM',
  'LINENO',
  'SECONDS',
  '__proto__',
  'constructor',
  'prototype',
]);

const BLOCKED_PERSISTED_ENV_PREFIXES: readonly string[] = ['LD_', 'DYLD_', 'NODE_'];

/** `just-bash` 默认注入的只读/环境特征变量，动态导出兜底时忽略未变更的内置项。 */
const JUST_BASH_STARTUP_ENV_KEYS: ReadonlySet<string> = new Set([
  'OSTYPE',
  'MACHTYPE',
  'HOSTTYPE',
  'HOSTNAME',
  'OPTIND',
]);

const textEncoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** 判断变量名是否允许进入会话持久化环境变量表。 */
function isAllowedPersistedEnvKey(key: string): boolean {
  if (!VALID_ENV_KEY_RE.test(key)) return false;
  if (BLOCKED_PERSISTED_ENV_KEYS.has(key)) return false;
  if (hasForbiddenPathSegment(key)) return false;
  for (const prefix of BLOCKED_PERSISTED_ENV_PREFIXES) {
    if (key.startsWith(prefix)) return false;
  }
  return true;
}

/** 清洗并按条目数（≤ 64）与总 UTF-8 字节数（≤ 32 KiB）钳制持久化环境变量表。 */
function sanitizePersistedEnv(raw: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  let totalBytes = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') continue;
    if (!isAllowedPersistedEnvKey(key)) continue;
    const entryBytes = utf8ByteLength(key) + utf8ByteLength(value);
    if (count >= MAX_PERSISTED_ENV_VARS || totalBytes + entryBytes > MAX_PERSISTED_ENV_BYTES) {
      continue;
    }
    out[key] = value;
    count += 1;
    totalBytes += entryBytes;
  }
  return out;
}

/** 计算相对于 `workspaceRoot` 的子目录路径；位于工作区根时返回空串 `''`。 */
function computeRelativeCwd(workspaceRoot: string, cwd: string): string {
  if (cwd === workspaceRoot) return '';
  if (cwd.startsWith(`${workspaceRoot}/`)) {
    return cwd.slice(workspaceRoot.length + 1);
  }
  // 人工终端（全局作用域）切到工作区外时返回绝对路径，界面据此展示真实位置。
  return cwd.startsWith('/') && cwd !== '/tmp' && !cwd.startsWith('/tmp/') ? cwd : '';
}

/**
 * 逐级 `lstat` 校验 `candidatePath` 是否为 `workspaceRoot` 内的真实目录且无任何符号链接祖先。
 *
 * - 当 `candidatePath === workspaceRoot` 且工作区尚未落盘（`ENOENT`）时视为有效虚拟根目录；
 * - 任何 `/tmp`、越界路径、已删除目录、被替换为文件或符号链接的路径均返回 `null`。
 */
async function validateRealWorkspaceDir(
  workspaceRoot: string,
  candidatePath: string,
): Promise<string | null> {
  if (
    typeof candidatePath !== 'string'
    || candidatePath.length === 0
    || !candidatePath.isWellFormed()
    || candidatePath.includes('\0')
  ) {
    return null;
  }
  if (hasForbiddenPathSegment(candidatePath)) return null;
  if (escapesRootViaDotDot(candidatePath, workspaceRoot, 0)) return null;

  const norm = normalizePath(candidatePath);
  const rootPrefix = workspaceRoot === '/' ? '/' : `${workspaceRoot}/`;
  if (norm !== workspaceRoot && !norm.startsWith(rootPrefix)) {
    return null;
  }
  if (hasForbiddenPathSegment(norm)) return null;

  let rootStat;
  try {
    rootStat = await vfs.lstat(workspaceRoot);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT' && norm === workspaceRoot) {
      return workspaceRoot;
    }
    return null;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return null;
  }
  if (norm === workspaceRoot) {
    return workspaceRoot;
  }

  const segments = norm.slice(rootPrefix.length).split('/').filter(Boolean);
  let current = workspaceRoot;
  for (const seg of segments) {
    current = current === '/' ? `/${seg}` : `${current}/${seg}`;
    let st;
    try {
      st = await vfs.lstat(current);
    } catch {
      return null;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return null;
    }
  }
  return norm;
}

// ─── 顶层 AST 导出 / 取消导出 / PWD 直接改写分析 ───

function extractStaticWordPart(part: WordPart): { text: string; isStatic: boolean } {
  switch (part.type) {
    case 'Literal':
    case 'SingleQuoted':
    case 'Escaped':
      return { text: part.value, isStatic: true };
    case 'DoubleQuoted': {
      let text = '';
      for (const inner of part.parts) {
        const res = extractStaticWordPart(inner);
        text += res.text;
        if (!res.isStatic) return { text, isStatic: false };
      }
      return { text, isStatic: true };
    }
    default:
      return { text: '', isStatic: false };
  }
}

function inspectWordStaticPrefix(word: WordNode): { prefix: string; fullyStatic: boolean } {
  let prefix = '';
  for (const part of word.parts) {
    const res = extractStaticWordPart(part);
    prefix += res.text;
    if (!res.isStatic) {
      return { prefix, fullyStatic: false };
    }
  }
  return { prefix, fullyStatic: true };
}

function extractVarNameFromArg(word: WordNode): { name?: string; hasEquals: boolean; dynamicName: boolean } {
  const { prefix, fullyStatic } = inspectWordStaticPrefix(word);
  const eqIdx = prefix.indexOf('=');
  if (eqIdx !== -1) {
    const rawName = prefix.slice(0, eqIdx).replace(/\+$/, '');
    if (VALID_ENV_KEY_RE.test(rawName)) {
      return { name: rawName, hasEquals: true, dynamicName: false };
    }
    return { hasEquals: true, dynamicName: false };
  }
  if (fullyStatic) {
    if (VALID_ENV_KEY_RE.test(prefix)) {
      return { name: prefix, hasEquals: false, dynamicName: false };
    }
    return { hasEquals: false, dynamicName: false };
  }
  return { hasEquals: false, dynamicName: true };
}

/**
 * 静态分析命令在顶层 Shell 作用域内发生的导出（`export` / `declare -x` / `typeset -x` / `set -a`）、
 * 取消导出（`export -n` / `declare +x`）以及直接改写/清除 `PWD` 的行为。
 *
 * 刻意不深入子 shell `(...)`、命令替换 `$(...)` 与多段管道（`just-bash` 默认 `lastpipe=false`），
 * 以匹配真实 Bash 顶层作用域语义。
 */
function analyzeShellStateChanges(command: string): ShellEnvChangeAnalysis {
  let ast: ScriptNode;
  try {
    ast = parseShellAst(command).ast;
  } catch {
    return {
      exported: new Set(),
      andChainExported: new Set(),
      conditionalExported: new Set(),
      locallyAssigned: new Set(),
      unexported: new Set(),
      andChainUnexported: new Set(),
      sawDynamicExport: false,
      mutatedPwdDirectly: true,
    };
  }

  const exported = new Set<string>();
  const andChainExported = new Set<string>();
  const conditionalExported = new Set<string>();
  const locallyAssigned = new Set<string>();
  const unexported = new Set<string>();
  const andChainUnexported = new Set<string>();
  const functions = new Map<string, FunctionDefNode>();
  const activeFunctions = new Set<string>();
  let sawDynamicExport = false;
  let allexport = false;
  let mutatedPwdDirectly = false;

  const markExported = (name: string, execCond: ExecCondition): void => {
    if (execCond === 'unconditional') {
      unexported.delete(name);
      andChainUnexported.delete(name);
      exported.add(name);
    } else if (execCond === 'andChain') {
      // 严禁在 andChain 分支改写无条件集合；优先级留待 reconcilePersistedEnv 按 exitCode === 0 结算。
      andChainUnexported.delete(name);
      andChainExported.add(name);
    } else {
      conditionalExported.add(name);
    }
  };

  const markUnexported = (name: string, execCond: ExecCondition): void => {
    if (execCond === 'unconditional') {
      exported.delete(name);
      andChainExported.delete(name);
      andChainUnexported.delete(name);
      unexported.add(name);
    } else if (execCond === 'andChain') {
      // 严禁在 andChain 分支改写无条件集合；仅维护 andChain 内部先后顺序。
      andChainExported.delete(name);
      andChainUnexported.add(name);
    }
  };

  const inspectRedirFdVars = (redirections: ReadonlyArray<{ fdVariable?: string }>): void => {
    for (const redir of redirections) {
      if (redir.fdVariable && redir.fdVariable.split('[')[0] === 'PWD') {
        mutatedPwdDirectly = true;
      }
    }
  };

  const inspectSimpleCommand = (
    cmd: SimpleCommandNode,
    execCond: ExecCondition,
    allowAndChain: boolean,
  ): void => {
    inspectRedirFdVars(cmd.redirections);
    const hasCommandName = cmd.name !== null;
    for (const assign of cmd.assignments) {
      const base = assign.name.split('[')[0];
      if (!hasCommandName) {
        if (base === 'PWD') mutatedPwdDirectly = true;
        if (VALID_ENV_KEY_RE.test(base)) {
          if (allexport) {
            markExported(base, execCond);
          } else {
            locallyAssigned.add(base);
          }
        }
      }
    }

    if (!cmd.name) return;

    const nameInfo = inspectWordStaticPrefix(cmd.name);
    if (!nameInfo.fullyStatic) {
      sawDynamicExport = true;
      mutatedPwdDirectly = true;
      return;
    }

    let commandName = nameInfo.prefix;
    let args = cmd.args;

    // 剥离 `builtin` / `command` 包装前缀
    while ((commandName === 'builtin' || commandName === 'command') && args.length > 0) {
      let idx = 0;
      if (commandName === 'command') {
        let queryOnly = false;
        while (idx < args.length) {
          const opt = inspectWordStaticPrefix(args[idx]);
          if (opt.fullyStatic && opt.prefix === '--') {
            idx += 1;
            break;
          }
          if (opt.fullyStatic && /^-[pvV]+$/.test(opt.prefix)) {
            if (opt.prefix.includes('v') || opt.prefix.includes('V')) queryOnly = true;
            idx += 1;
            continue;
          }
          break;
        }
        if (queryOnly) return;
      } else {
        const first = inspectWordStaticPrefix(args[0]);
        if (first.fullyStatic && first.prefix === '--') idx = 1;
      }
      if (idx >= args.length) return;
      const inner = inspectWordStaticPrefix(args[idx]);
      if (!inner.fullyStatic) {
        sawDynamicExport = true;
        mutatedPwdDirectly = true;
        return;
      }
      commandName = inner.prefix;
      args = args.slice(idx + 1);
    }

    if (commandName === 'export') {
      let removeExport = false;
      let isFunc = false;
      let afterDoubleDash = false;
      for (const arg of args) {
        const info = inspectWordStaticPrefix(arg);
        if (!afterDoubleDash && info.fullyStatic && info.prefix.startsWith('-') && info.prefix !== '-') {
          if (info.prefix === '--') {
            afterDoubleDash = true;
            continue;
          }
          if (info.prefix.includes('n')) removeExport = true;
          if (info.prefix.includes('f')) isFunc = true;
          continue;
        }
        if (isFunc) continue;
        const parsed = extractVarNameFromArg(arg);
        if (parsed.dynamicName) {
          if (!removeExport) sawDynamicExport = true;
          mutatedPwdDirectly = true;
          continue;
        }
        if (!parsed.name) continue;
        if (parsed.name === 'PWD' && parsed.hasEquals) {
          mutatedPwdDirectly = true;
        }
        if (removeExport) {
          markUnexported(parsed.name, execCond);
          if (parsed.hasEquals) locallyAssigned.add(parsed.name);
        } else {
          markExported(parsed.name, execCond);
        }
      }
      return;
    }

    if (commandName === 'declare' || commandName === 'typeset') {
      let addExport = false;
      let removeExport = false;
      let printOnly = false;
      let isFunc = false;
      let isNameref = false;
      let afterDoubleDash = false;
      for (const arg of args) {
        const info = inspectWordStaticPrefix(arg);
        if (
          !afterDoubleDash
          && info.fullyStatic
          && (info.prefix.startsWith('-') || info.prefix.startsWith('+'))
          && info.prefix !== '-'
          && info.prefix !== '+'
        ) {
          if (info.prefix === '--') {
            afterDoubleDash = true;
            continue;
          }
          if (info.prefix.startsWith('-')) {
            if (info.prefix.includes('x')) {
              addExport = true;
              removeExport = false;
            }
            if (info.prefix.includes('n')) isNameref = true;
            if (info.prefix.includes('p')) printOnly = true;
            if (info.prefix.includes('f') || info.prefix.includes('F')) isFunc = true;
          } else if (info.prefix.startsWith('+') && info.prefix.includes('x')) {
            removeExport = true;
            addExport = false;
          }
          continue;
        }
        if (isFunc) continue;
        const parsed = extractVarNameFromArg(arg);
        if (parsed.dynamicName) {
          if (addExport || allexport) sawDynamicExport = true;
          if (!printOnly) mutatedPwdDirectly = true;
          continue;
        }
        if (!parsed.name) continue;
        if (parsed.name === 'PWD' && parsed.hasEquals) {
          mutatedPwdDirectly = true;
        }
        if (isNameref) {
          const eqIdx = info.prefix.indexOf('=');
          const rhsBase = eqIdx === -1 ? '' : info.prefix.slice(eqIdx + 1).split('[')[0];
          if (!info.fullyStatic || eqIdx === -1 || rhsBase === '' || rhsBase === 'PWD') {
            mutatedPwdDirectly = true;
          }
        }
        if (removeExport) {
          markUnexported(parsed.name, execCond);
          if (parsed.hasEquals) locallyAssigned.add(parsed.name);
        } else if ((addExport || allexport) && (!printOnly || parsed.hasEquals)) {
          markExported(parsed.name, execCond);
        } else if (!printOnly && parsed.hasEquals) {
          locallyAssigned.add(parsed.name);
        }
      }
      return;
    }

    if (commandName === 'readonly' || commandName === 'local') {
      const isLocal = commandName === 'local';
      let isFunc = false;
      let isNameref = false;
      let afterDoubleDash = false;
      for (const arg of args) {
        const info = inspectWordStaticPrefix(arg);
        if (
          !afterDoubleDash
          && info.fullyStatic
          && (info.prefix.startsWith('-') || (isLocal && info.prefix.startsWith('+')))
          && info.prefix !== '-'
          && info.prefix !== '+'
        ) {
          if (info.prefix === '--') {
            afterDoubleDash = true;
            continue;
          }
          if (info.prefix.startsWith('-')) {
            if (info.prefix.includes('f') || (isLocal && info.prefix.includes('F'))) isFunc = true;
            if (isLocal && info.prefix.includes('n')) isNameref = true;
          }
          continue;
        }
        if (isFunc) continue;
        const parsed = extractVarNameFromArg(arg);
        if (parsed.dynamicName) {
          if (!isLocal && allexport) sawDynamicExport = true;
          mutatedPwdDirectly = true;
          continue;
        }
        if (!parsed.name) continue;
        if (parsed.name === 'PWD' && (isLocal || parsed.hasEquals)) {
          mutatedPwdDirectly = true;
        }
        if (isNameref) {
          const eqIdx = info.prefix.indexOf('=');
          const rhsBase = eqIdx === -1 ? '' : info.prefix.slice(eqIdx + 1).split('[')[0];
          if (!info.fullyStatic || eqIdx === -1 || rhsBase === '' || rhsBase === 'PWD') {
            mutatedPwdDirectly = true;
          }
        }
        if (!isLocal && allexport) {
          markExported(parsed.name, execCond);
        } else if (isLocal || parsed.hasEquals) {
          locallyAssigned.add(parsed.name);
        }
      }
      return;
    }

    if (commandName === 'unset') {
      let isFuncOnly = false;
      let afterDoubleDash = false;
      for (const arg of args) {
        const info = inspectWordStaticPrefix(arg);
        if (!afterDoubleDash && info.fullyStatic && info.prefix.startsWith('-') && info.prefix !== '-') {
          if (info.prefix === '--') {
            afterDoubleDash = true;
          } else if (info.prefix.includes('f') && !info.prefix.includes('v')) {
            isFuncOnly = true;
          } else if (info.prefix.includes('v')) {
            isFuncOnly = false;
          }
          continue;
        }
        if (isFuncOnly) continue;
        if (!info.fullyStatic) {
          mutatedPwdDirectly = true;
          continue;
        }
        const base = info.prefix.split('[')[0];
        if (base === 'PWD') {
          mutatedPwdDirectly = true;
        } else if (VALID_ENV_KEY_RE.test(base) && !info.prefix.includes('[')) {
          // `unset VAR` 会同时清除导出属性，防止后续 `VAR=local` 把局部变量泄漏进持久化表
          markUnexported(base, execCond);
        }
      }
      return;
    }

    if (commandName === 'printf') {
      let expectVar = false;
      let afterDoubleDash = false;
      const recordPrintfTarget = (raw: string | undefined): void => {
        if (raw === undefined) {
          mutatedPwdDirectly = true;
          return;
        }
        const base = raw.split('[')[0];
        if (base === 'PWD') {
          mutatedPwdDirectly = true;
        } else if (VALID_ENV_KEY_RE.test(base)) {
          if (allexport) markExported(base, execCond);
          else locallyAssigned.add(base);
        }
      };
      for (const arg of args) {
        const info = inspectWordStaticPrefix(arg);
        if (expectVar) {
          expectVar = false;
          recordPrintfTarget(info.fullyStatic ? info.prefix : undefined);
          continue;
        }
        if (!afterDoubleDash && info.fullyStatic && info.prefix.startsWith('-') && info.prefix !== '-') {
          if (info.prefix === '--') {
            afterDoubleDash = true;
            continue;
          }
          if (info.prefix === '-v') {
            expectVar = true;
            continue;
          }
          if (info.prefix.startsWith('-v') && info.prefix.length > 2) {
            recordPrintfTarget(info.prefix.slice(2));
          }
        }
      }
      return;
    }

    if (commandName === 'read' || commandName === 'mapfile' || commandName === 'readarray') {
      let afterDoubleDash = false;
      let expectSkipVal = false;
      for (const arg of args) {
        const info = inspectWordStaticPrefix(arg);
        if (expectSkipVal) {
          expectSkipVal = false;
          continue;
        }
        if (!afterDoubleDash && info.fullyStatic && info.prefix.startsWith('-') && info.prefix !== '-') {
          if (info.prefix === '--') {
            afterDoubleDash = true;
            continue;
          }
          if (
            (commandName === 'read' && /^-[dinNptu]$/.test(info.prefix))
            || (commandName !== 'read' && /^-[dnOsucC]$/.test(info.prefix))
          ) {
            expectSkipVal = true;
          }
          continue;
        }
        if (!info.fullyStatic) {
          mutatedPwdDirectly = true;
          continue;
        }
        const base = info.prefix.split('[')[0];
        if (base === 'PWD') {
          mutatedPwdDirectly = true;
        } else if (VALID_ENV_KEY_RE.test(base)) {
          if (allexport) markExported(base, execCond);
          else locallyAssigned.add(base);
        }
      }
      return;
    }

    if (commandName === 'getopts') {
      let start = 0;
      if (args[0]) {
        const first = inspectWordStaticPrefix(args[0]);
        if (first.fullyStatic && first.prefix === '--') {
          start = 1;
        }
      }
      const targetArg = args[start + 1];
      if (targetArg) {
        const info = inspectWordStaticPrefix(targetArg);
        if (!info.fullyStatic) {
          mutatedPwdDirectly = true;
          if (allexport) sawDynamicExport = true;
        } else {
          const base = info.prefix.split('[')[0];
          if (base === 'PWD') {
            mutatedPwdDirectly = true;
          } else if (VALID_ENV_KEY_RE.test(base)) {
            if (allexport) markExported(base, execCond);
            else locallyAssigned.add(base);
          }
        }
      }
      return;
    }

    if (commandName === 'let') {
      for (const arg of args) {
        const info = inspectWordStaticPrefix(arg);
        if (!info.fullyStatic || PWD_ARITH_MUTATION_RE.test(info.prefix)) {
          mutatedPwdDirectly = true;
        }
      }
      return;
    }

    if (commandName === 'set') {
      // 仅无条件执行的 `set -a` / `set +a` 才影响后续语句的静态 allexport 判定；
      // 遇到 `--`、`-`、`+`、首个非选项位置参数或动态参数时立即终止选项解析。
      if (execCond !== 'unconditional') return;
      for (let i = 0; i < args.length; i++) {
        const info = inspectWordStaticPrefix(args[i]);
        if (!info.fullyStatic) break;
        const opt = info.prefix;
        if (opt === '--' || opt === '-' || opt === '+') break;
        if (!opt.startsWith('-') && !opt.startsWith('+')) break;
        if (opt === '-o' || opt === '+o') {
          const next = args[i + 1] ? inspectWordStaticPrefix(args[i + 1]) : undefined;
          if (next?.fullyStatic && next.prefix === 'allexport') {
            allexport = opt === '-o';
          }
          i += 1;
          continue;
        }
        if (opt.startsWith('-') && !opt.startsWith('--') && opt.includes('a')) {
          allexport = true;
        } else if (opt.startsWith('+') && !opt.startsWith('++') && opt.includes('a')) {
          allexport = false;
        }
      }
      return;
    }

    if (commandName === 'eval' || commandName === 'source' || commandName === '.') {
      sawDynamicExport = true;
      mutatedPwdDirectly = true;
      return;
    }

    const fn = functions.get(commandName);
    if (fn && !activeFunctions.has(commandName)) {
      activeFunctions.add(commandName);
      try {
        visitCommand(fn.body, execCond, allowAndChain);
      } finally {
        activeFunctions.delete(commandName);
      }
    }
  };

  const visitCommand = (cmd: CommandNode, execCond: ExecCondition, allowAndChain: boolean): void => {
    switch (cmd.type) {
      case 'SimpleCommand':
        inspectSimpleCommand(cmd, execCond, allowAndChain);
        return;
      case 'FunctionDef':
        functions.set(cmd.name, cmd);
        return;
      case 'Subshell':
        // 子 shell 独立隔离，绝不向顶层泄漏 cwd 或导出变量
        return;
      case 'Group':
        inspectRedirFdVars(cmd.redirections);
        visitStatements(cmd.body, execCond, allowAndChain);
        return;
      case 'If':
        inspectRedirFdVars(cmd.redirections);
        for (const clause of cmd.clauses) {
          visitStatements(clause.condition, 'conditional', false);
          visitStatements(clause.body, 'conditional', false);
        }
        if (cmd.elseBody) visitStatements(cmd.elseBody, 'conditional', false);
        return;
      case 'For':
        inspectRedirFdVars(cmd.redirections);
        if (cmd.variable === 'PWD') {
          mutatedPwdDirectly = true;
        } else if (VALID_ENV_KEY_RE.test(cmd.variable)) {
          if (allexport) markExported(cmd.variable, 'conditional');
          else locallyAssigned.add(cmd.variable);
        }
        visitStatements(cmd.body, 'conditional', false);
        return;
      case 'CStyleFor':
        inspectRedirFdVars(cmd.redirections);
        for (const part of [cmd.init, cmd.condition, cmd.update]) {
          if (part?.originalText && PWD_ARITH_MUTATION_RE.test(part.originalText)) {
            mutatedPwdDirectly = true;
          }
        }
        visitStatements(cmd.body, 'conditional', false);
        return;
      case 'While':
      case 'Until':
        inspectRedirFdVars(cmd.redirections);
        visitStatements(cmd.condition, 'conditional', false);
        visitStatements(cmd.body, 'conditional', false);
        return;
      case 'Case':
        inspectRedirFdVars(cmd.redirections);
        for (const item of cmd.items) {
          visitStatements(item.body, 'conditional', false);
        }
        return;
      case 'ArithmeticCommand':
        inspectRedirFdVars(cmd.redirections);
        if (cmd.expression.originalText && PWD_ARITH_MUTATION_RE.test(cmd.expression.originalText)) {
          mutatedPwdDirectly = true;
        }
        return;
      case 'ConditionalCommand':
        inspectRedirFdVars(cmd.redirections);
        return;
    }
  };

  const visitPipeline = (
    pipeline: PipelineNode,
    execCond: ExecCondition,
    allowAndChain: boolean,
  ): void => {
    // 仅单段管道运行在当前顶层壳内；多段管道各阶段在子 shell 中执行。
    if (pipeline.commands.length !== 1) return;
    visitCommand(pipeline.commands[0], execCond, allowAndChain && !pipeline.negated);
  };

  const visitStatements = (
    statements: readonly StatementNode[],
    scopeCond: ExecCondition,
    allowAndChain: boolean,
  ): void => {
    for (let sIdx = 0; sIdx < statements.length; sIdx++) {
      const stmt = statements[sIdx];
      // 后台语句 `&` 运行在子 shell 中，绝不向顶层泄漏 cwd 或导出变量。
      if (stmt.background) continue;
      const isLastStmt = sIdx === statements.length - 1;
      if (stmt.pipelines.length === 0) continue;

      // 只有当脚本尾部整条语句为纯 `&&` 链（不含 `||` / 后续语句 / 取反外层）时，
      // `exitCode === 0` 才能证明链上每个分支均已实际执行。
      const isPureAndChain = stmt.operators.every((op) => op === '&&');
      const stmtAllowsAndChain =
        allowAndChain && isLastStmt && scopeCond === 'unconditional' && isPureAndChain;

      visitPipeline(stmt.pipelines[0], scopeCond, stmtAllowsAndChain);
      for (let i = 0; i < stmt.operators.length; i++) {
        const nextPipeline = stmt.pipelines[i + 1];
        if (!nextPipeline) break;
        const nextCond: ExecCondition = stmtAllowsAndChain ? 'andChain' : 'conditional';
        visitPipeline(nextPipeline, nextCond, stmtAllowsAndChain);
      }
    }
  };

  visitStatements(ast.statements, 'unconditional', true);

  return {
    exported,
    andChainExported,
    conditionalExported,
    locallyAssigned,
    unexported,
    andChainUnexported,
    sawDynamicExport,
    mutatedPwdDirectly,
  };
}

/**
 * 计算本次命令产生的导出变量增量（新增 / 变更 / 移除），并以并发安全方式合并到当前活跃的持久化变量表。
 *
 * 相比直接从陈旧的 `startPersisted` 全量重建，增量合并确保并发 `readonly` 命令不会互相抹除
 * 不相交的环境变量（也不复活已被另一条命令 `unset` 的变量），同时严格执行 64 条 / 32 KiB 预算。
 */
function reconcilePersistedEnv(
  currentPersisted: Readonly<Record<string, string>>,
  startPersisted: Readonly<Record<string, string>>,
  execEnv: Readonly<Record<string, string>>,
  initialExecEnv: Readonly<Record<string, string>>,
  analysis: ShellEnvChangeAnalysis,
  exitCode = 0,
): Record<string, string> {
  const effectiveExported = new Set<string>(analysis.exported);
  const effectiveUnexported = new Set<string>(analysis.unexported);

  if (exitCode === 0) {
    for (const key of analysis.andChainExported) {
      effectiveUnexported.delete(key);
      effectiveExported.add(key);
    }
    for (const key of analysis.andChainUnexported) {
      effectiveExported.delete(key);
      effectiveUnexported.add(key);
    }
  }

  for (const key of analysis.conditionalExported) {
    // 仅在未以非导出形式局部赋值且未被有效取消导出时，才允许提升条件分支中的 export
    if (!analysis.locallyAssigned.has(key) && !effectiveUnexported.has(key)) {
      effectiveExported.add(key);
    }
  }

  const removed = new Set<string>(effectiveUnexported);
  for (const key of Object.keys(startPersisted)) {
    if (!Object.prototype.hasOwnProperty.call(execEnv, key)) {
      removed.add(key);
    }
  }

  const updates = new Map<string, string>();

  // 1. 本次命令修改了原本已持久化的导出变量值
  for (const [key, startVal] of Object.entries(startPersisted)) {
    if (removed.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(execEnv, key)) continue;
    const val = execEnv[key];
    if (typeof val === 'string' && val !== startVal && isAllowedPersistedEnvKey(key)) {
      updates.set(key, val);
    }
  }

  // 2. 本次命令显式导出的变量（覆盖任何早前的同键移除）
  for (const key of effectiveExported) {
    if (effectiveUnexported.has(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(execEnv, key)) continue;
    const val = execEnv[key];
    if (typeof val === 'string' && isAllowedPersistedEnvKey(key)) {
      removed.delete(key);
      updates.set(key, val);
    }
  }

  // 3. 动态导出（`eval` / `export "$k=v"`）时补采本次新增或变更的非内置用户变量
  if (analysis.sawDynamicExport) {
    for (const [key, val] of Object.entries(execEnv)) {
      if (typeof val !== 'string') continue;
      if (effectiveUnexported.has(key)) continue;
      if (JUST_BASH_STARTUP_ENV_KEYS.has(key) && initialExecEnv[key] === val) continue;
      if (!Object.prototype.hasOwnProperty.call(initialExecEnv, key) || initialExecEnv[key] !== val) {
        if (isAllowedPersistedEnvKey(key)) {
          removed.delete(key);
          updates.set(key, val);
        }
      }
    }
  }

  // 将增量合并到当前实时持久化表，保留并发执行写入的不相交变量
  const candidates: Array<[string, string]> = [];
  const seen = new Set<string>();
  const pushCandidate = (key: string, value: string): void => {
    if (seen.has(key)) return;
    if (!isAllowedPersistedEnvKey(key)) return;
    seen.add(key);
    candidates.push([key, value]);
  };

  for (const [key, currentVal] of Object.entries(currentPersisted)) {
    if (removed.has(key)) continue;
    if (updates.has(key)) {
      pushCandidate(key, updates.get(key)!);
    } else if (typeof currentVal === 'string') {
      pushCandidate(key, currentVal);
    }
  }

  for (const [key, val] of updates.entries()) {
    pushCandidate(key, val);
  }

  const next: Record<string, string> = {};
  let count = 0;
  let totalBytes = 0;
  for (const [key, value] of candidates) {
    const entryBytes = utf8ByteLength(key) + utf8ByteLength(value);
    if (count >= MAX_PERSISTED_ENV_VARS || totalBytes + entryBytes > MAX_PERSISTED_ENV_BYTES) {
      continue;
    }
    next[key] = value;
    count += 1;
    totalBytes += entryBytes;
  }
  return next;
}

export {
  analyzeShellStateChanges,
  computeRelativeCwd,
  isAllowedPersistedEnvKey,
  reconcilePersistedEnv,
  sanitizePersistedEnv,
  validateRealWorkspaceDir,
};
