// 虚拟 Shell 命令静态风险分类器：复用 `just-bash` 官方 AST 解析器（零执行），
// 按「宁可误升、绝不误降」原则将命令分为 `readonly` / `workspaceWrite` / `destructiveOrDynamic` / `blocked`。
//
// 安全定位：
// 1. 这是审批门禁的前置静态防线（映射到 `offlineScript` / `workspaceEdit` / `manual` / `blocked`）；
// 2. 任何语法错误、超限解析异常、未知命令、动态命令名或无法证明只读的结构一律保守升级；
// 3. 路径边界判定复用 `lib/persistence/vfs-paths.ts` 单一事实源；
// 4. 运行期仍由 `ShellVfsAdapter(mode: 'readonly')` 兜底硬锁，形成双保险。

import {
  WORKSPACES_ROOT,
  escapesRootViaDotDot,
  hasForbiddenPathSegment,
  isProtectedCebianPath,
  isSystemVfsPath,
  isWithinPath,
  normalizePath,
  resolveSessionWorkspacePath,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import { assertNever, isValidSessionId } from '@/lib/utils';
import { parseShellAst, type ShellAst } from './engine';
import type { ShellFsScope, ShellRiskLevel } from './types';

// 从 `just-bash/browser` 公开的 `ShellAst` 派生 AST 节点类型，避免触碰包内私有路径。
type ScriptNode = ShellAst;
type StatementNode = ScriptNode['statements'][number];
type PipelineNode = StatementNode['pipelines'][number];
type CommandNode = PipelineNode['commands'][number];
type SimpleCommandNode = Extract<CommandNode, { type: 'SimpleCommand' }>;
type FunctionDefNode = Extract<CommandNode, { type: 'FunctionDef' }>;
type AssignmentNode = SimpleCommandNode['assignments'][number];
type WordNode = NonNullable<SimpleCommandNode['name']>;
type WordPart = WordNode['parts'][number];
type RedirectionNode = SimpleCommandNode['redirections'][number];
type HereDocNode = Extract<RedirectionNode['target'], { type: 'HereDoc' }>;
type ArithmeticCommandNode = Extract<CommandNode, { type: 'ArithmeticCommand' }>;
type ArithmeticExpressionNode = ArithmeticCommandNode['expression'];
type ArithExpr = ArithmeticExpressionNode['expression'];
type ConditionalCommandNode = Extract<CommandNode, { type: 'ConditionalCommand' }>;
type ConditionalExpressionNode = ConditionalCommandNode['expression'];

interface ClassifyShellCommandOptions {
  /** 当前会话 ID（合法 UUID，锁定 `/workspaces/<sessionId>` 边界）。 */
  sessionId: string;
  /** 可选执行子目录（相对工作区或工作区内绝对路径，默认会话工作区根）。 */
  cwd?: string;
  /** 开启「严格只读模式」后，任何非 `readonly` 命令均直接判为 `blocked`。 */
  strictReadOnly?: boolean;
  /**
   * 路径边界作用域：默认 `workspace`（越出当前会话工作区即 `blocked`）；
   * `global` 允许整个 VFS，仅拦截非法路径与对系统初始目录本身的删除 / 改名。
   */
  scope?: ShellFsScope;
}

interface ShellClassification {
  level: ShellRiskLevel;
  /** 仅当 `level === 'blocked'` 时提供面向用户与 LLM 的清晰阻断原因。 */
  reason?: string;
  /** 命令是否需要网络访问（调用了 `curl` / `wget`）。 */
  network?: boolean;
}

type EvaluatedWord =
  | {
    kind: 'static';
    values: string[];
    hasGlob: boolean;
    /** 词首是否为未加引号的 `TildeExpansion`（仅无用户名的 `~`），用于区分 `~/a` 与字面 `"~/a"`。 */
    hasLeadingTildeExpansion?: boolean;
    /** 词中 `=` 后紧跟未加引号的 `TildeExpansion`（如 `export HOME=~/sub`、`--chdir=~`）。 */
    hasTildeAfterEquals?: boolean;
  }
  | {
    kind: 'dynamic';
    staticPrefix: string;
    staticSegments: string[];
    hasLeadingTildeExpansion?: boolean;
    hasTildeAfterEquals?: boolean;
    /** 当词以裸 `$HOME` / `${HOME}` 开头时记录紧随其后的静态后缀，便于在 `HOME` 未改写时做根深度越界检测。 */
    homeSuffix?: string;
  };

interface ClassifierContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  /** 全局作用域：`workspaceRoot` 为 `/`，跳过受保护目录 / 跨会话拦截。 */
  readonly globalScope: boolean;
  /** 脚本是否调用了联网命令（`curl` / `wget`）。 */
  usesNetwork: boolean;
  currentCwd: string;
  depth: number;
  level: ShellRiskLevel;
  reason?: string;
  /** 标记脚本中是否出现过算术求值（`$((...))`、`((...))`、`let`、`[[ -eq ]]`、`[[ -v ]]`、数组下标等）。 */
  hasArithmeticEval: boolean;
  /** 标记脚本中是否主动改写或清除过 `HOME` 变量。 */
  homeReassigned: boolean;
  /** 标记脚本中是否设置过 `CDPATH`（可能改变相对 `cd` 的目标根目录）。 */
  cdpathAssigned: boolean;
  /** 记录脚本内通过函数定义声明的用户函数（包括遮蔽内置命令的函数），用于调用点 cwd 复检与保守升级。 */
  definedFunctions: Map<string, FunctionDefNode>;
  /** 防止递归函数调用在调用点复检时无限展开。 */
  fnCallStack: Set<string>;
  /** 记录赋值/`for`/`<<<`/`<<`/`set`/`printf -v` 中含字面 `$(` / `` ` `` 的字符串值，与算术求值并存时触发防注入升级。 */
  taintedArithLiterals: string[];
  /** 记录 `echo`/`printf` 输出中含字面 `$(` / `` ` `` 的字符串，与输出捕获（`$(...)`/`read`/`$_`）及算术求值并存时升级。 */
  taintedOutputLiterals: string[];
  /** 标记变量写入字面量中是否分别出现字面 `$` 与 `(`（防止 `s='$'; p='(...)'; a="$s$p"; $((a))` 分段拼接绕过）。 */
  hasTaintedDollarLiteral: boolean;
  hasTaintedLParenLiteral: boolean;
  /** 标记 `echo`/`printf` 输出字面量中是否分别出现字面 `$` 与 `(`。 */
  hasOutputDollarLiteral: boolean;
  hasOutputLParenLiteral: boolean;
  /** 标记脚本中存在变量拼接（多段动态展开、`+=`、`$var(`）或 `printf` 格式化拼接，避免将普通正则变量 `'(a|b)$'` 误报为分段注入。 */
  hasDynamicStringConcat: boolean;
  /** 标记脚本中是否出现过输出捕获（`$(...)`/`<(...)`/`read`/`mapfile`/`readarray` 或 `$_` 引用）。 */
  hasOutputCapture: boolean;
  /** 标记 `printf -v` 中是否含数值转义序列（`\x`/`\0`-`\7`/`\u`/`\U`），与算术求值并存时防止隐藏 `$`/`\`` 注入。 */
  hasPrintfVarEscape: boolean;
  /** 标记 `echo -e`/`printf` 输出中是否含数值转义序列。 */
  hasOutputEscape: boolean;
}

const TMP_ROOT = '/tmp';
const DEV_NULL = '/dev/null';
const MAX_BRACE_EXPANSIONS = 64;
const MAX_NESTED_SCRIPT_DEPTH = 4;

const RISK_RANK: Record<ShellRiskLevel, number> = {
  readonly: 0,
  workspaceWrite: 1,
  destructiveOrDynamic: 2,
  blocked: 3,
};

/** 联网命令集合：按高风险人工审批（完全访问下自动放行），并在执行期为本次命令开启网络访问。 */
const NETWORK_COMMANDS: ReadonlySet<string> = new Set([
  'curl',
  'wget',
]);

/** 始终归为删除或动态高风险的命令集合（路径越界时会继续升级为 `blocked`）。 */
const DESTRUCTIVE_OR_DYNAMIC_COMMANDS: ReadonlySet<string> = new Set([
  'rm',
  'rmdir',
  'unlink',
  'shred',
  'eval',
  'source',
  '.',
  'exec',
  'sh',
  'bash',
  'dash',
  'zsh',
  'xargs',
  'trap',
  'alias',
]);

/** 始终产生文件/目录写入或修改副作用的命令集合。 */
const WORKSPACE_WRITE_COMMANDS: ReadonlySet<string> = new Set([
  'cp',
  'mv',
  'mkdir',
  'touch',
  'ln',
  'chmod',
  'chown',
  'chgrp',
  'truncate',
  'tee',
  'install',
  'patch',
]);

/** 仅读取文件并写到标准输出的纯只读命令集合（所有文件参数均做路径边界检查）。 */
const READONLY_FILE_COMMANDS: ReadonlySet<string> = new Set([
  'cat',
  'head',
  'tail',
  'wc',
  'ls',
  'stat',
  'readlink',
  'file',
  'du',
  'diff',
  'comm',
  'join',
  'paste',
  'cut',
  'nl',
  'fold',
  'expand',
  'unexpand',
  'strings',
  'column',
  'od',
  'tac',
  'rev',
  'md5sum',
  'sha1sum',
  'sha256sum',
  'zcat',
  // Cebian 内置只读管道与产物登记命令（路径参数均受完整沙箱边界校验）
  'office2txt',
  'pdf2txt',
  'emit',
]);

/** 不得在只读通道中被静默改写或清除的 Shell 控制/运行期环境变量集合。 */
const PROTECTED_CONTROL_ENV_VARS: ReadonlySet<string> = new Set([
  'PATH',
  'IFS',
  'ENV',
  'BASH_ENV',
  'PROMPT_COMMAND',
  'SHELLOPTS',
  'BASHOPTS',
]);

function isProtectedControlEnvVar(name: string): boolean {
  return PROTECTED_CONTROL_ENV_VARS.has(name)
    || name.startsWith('LD_')
    || name.startsWith('DYLD_')
    || name.startsWith('NODE_');
}

/** 不操作磁盘文件的纯只读内置命令 / 文本流工具。 */
const READONLY_NON_FILE_COMMANDS: ReadonlySet<string> = new Set([
  'pwd',
  'basename',
  'dirname',
  'tr',
  'true',
  'false',
  ':',
  'seq',
  'expr',
  'date',
  'sleep',
  'yes',
  'clear',
  'printenv',
  'which',
  'type',
  'help',
  'whoami',
  'hostname',
  'dirs',
  'shopt',
  'shift',
  'exit',
  'return',
  'break',
  'continue',
  'times',
  'umask',
  'ulimit',
  'hash',
  'unalias',
]);

/** `[[ ... ]]` 中会触发算术求值的数值比较运算符。 */
const NUMERIC_COND_OPS: ReadonlySet<string> = new Set([
  '-eq', '-ne', '-lt', '-le', '-gt', '-ge',
]);

/** 只读/文件命令中以 `--flag=PATH` 形式传递文件路径的选项前缀。 */
const INLINE_PATH_LONG_FLAGS: readonly string[] = [
  '--files0-from=',
  '--from-file=',
  '--to-file=',
  '--exclude-from=',
  '--ignore-file=',
  '--file=',
  '--reference=',
];

/** `test` / `[` / `[[` 中的文件探测一元运算符（操作数为路径）。 */
const FILE_TEST_UNARY_OPS: ReadonlySet<string> = new Set([
  '-a', '-b', '-c', '-d', '-e', '-f', '-g', '-h', '-k', '-p',
  '-r', '-s', '-u', '-w', '-x', '-G', '-L', '-N', '-O', '-S',
]);

const FILE_TEST_BINARY_OPS: ReadonlySet<string> = new Set(['-nt', '-ot', '-ef']);

const GREP_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-m', '-A', '-B', '-C', '-d', '-D', '-g', '-t', '-T', '-M', '-j',
  '--max-count', '--after-context', '--before-context', '--context',
  '--context-separator', '--field-context-separator', '--field-match-separator',
  '--include', '--exclude', '--exclude-dir', '--glob', '--iglob',
  '--type', '--type-not', '--max-depth', '--color', '--label',
  '--devices', '--directories', '--binary-files', '--encoding',
  '--engine', '--sort', '--sortr', '--replace', '--pre-glob',
]);

const FIND_SAFE_VALUE_PREDICATES: ReadonlySet<string> = new Set([
  '-name', '-iname', '-path', '-ipath', '-wholename', '-iwholename',
  '-regex', '-iregex', '-regextype', '-type', '-xtype', '-maxdepth',
  '-mindepth', '-size', '-mtime', '-atime', '-ctime', '-mmin', '-amin',
  '-cmin', '-perm', '-links', '-inum',
  '-user', '-group', '-uid', '-gid', '-printf', '-fstype',
]);

/** `find` 中以文件路径作为比较基准的谓词（其参数必须经沙箱路径边界校验）。 */
const FIND_PATH_VALUE_PREDICATES: ReadonlySet<string> = new Set([
  '-newer', '-anewer', '-cnewer', '-samefile',
]);

/** `test` / `[` 中的非文件路径一元操作符（消费紧随其后的单个操作数）。 */
const TEST_NON_FILE_UNARY_OPS: ReadonlySet<string> = new Set(['-z', '-n', '-t', '-o']);

/** `test` / `[` 中的非文件路径二元比较操作符。 */
const TEST_NON_FILE_BINARY_OPS: ReadonlySet<string> = new Set([
  '=', '==', '!=', '<', '>', '-eq', '-ne', '-lt', '-le', '-gt', '-ge',
]);

/** 匹配 `printf` / `echo -e` 中可编码 `$` / `` ` `` 的十六进制、Unicode 与八进制转义序列。 */
const PRINTF_NUMERIC_ESCAPE_RE = /\\(?:x[0-9a-fA-F]|u[0-9a-fA-F]|U[0-9a-fA-F]|[0-7])/;

/** 匹配算术表达式中对 `HOME` 的赋值或自增/自减（`HOME=1`、`HOME+=1`、`HOME++`、`++HOME` 等，排除 `==` 比较）。 */
const HOME_ARITH_MUTATION_RE =
  /\bHOME(?:\[[^\]]*\])?\s*(?:[+\-*/%&|^]=|<<=|>>=|=(?!=)|\+\+|--)|(?:\+\+|--)\s*HOME\b/;

/** 匹配算术表达式中对 `CDPATH` 的赋值或自增/自减。 */
const CDPATH_ARITH_MUTATION_RE =
  /\bCDPATH(?:\[[^\]]*\])?\s*(?:[+\-*/%&|^]=|<<=|>>=|=(?!=)|\+\+|--)|(?:\+\+|--)\s*CDPATH\b/;

/** 匹配算术表达式中对受保护控制环境变量（含 `LD_*` / `DYLD_*` / `NODE_*`）的赋值或自增/自减。 */
const PROTECTED_CONTROL_ENV_ARITH_MUTATION_RE =
  /\b(?:PATH|IFS|ENV|BASH_ENV|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|(?:LD|DYLD|NODE)_[A-Za-z0-9_]*)(?:\[[^\]]*\])?\s*(?:[+\-*/%&|^]=|<<=|>>=|=(?!=)|\+\+|--)|(?:\+\+|--)\s*(?:PATH|IFS|ENV|BASH_ENV|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|(?:LD|DYLD|NODE)_[A-Za-z0-9_]*)\b/;

/** 匹配算术表达式中以 `$var` / `${var}` 等动态展开结果作为左值的赋值或自增/自减（`just-bash` 会在 `$(( $v = 0 ))` 运行期先展开 `$v` 再赋值）。 */
const DYNAMIC_ARITH_TARGET_RE =
  /(?:\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[^}]+\}|[0-9@*#?!$]))(?:\[[^\]]*\])?\s*(?:[+\-*/%&|^]=|<<=|>>=|=(?!=)|\+\+|--)|(?:\+\+|--)\s*\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[^}]+\}|[0-9@*#?!$])/;

const SORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-k', '-t', '-S', '-T',
  '--key', '--field-separator', '--buffer-size', '--temporary-directory',
  '--parallel', '--batch-size', '--random-source', '--files0-from',
  '--sort',
]);

const RM_COMMANDS: ReadonlySet<string> = new Set(['rm', 'rmdir', 'unlink', 'shred']);

const STRICT_READONLY_REASON =
  'Strict read-only mode is enabled; mutating or dynamic shell commands are blocked.';

function escalate(ctx: ClassifierContext, level: ShellRiskLevel, reason?: string): void {
  if (RISK_RANK[level] > RISK_RANK[ctx.level]) {
    ctx.level = level;
    if (level === 'blocked') {
      ctx.reason = reason ?? 'Command is blocked by virtual shell security policy.';
    }
  } else if (level === 'blocked' && !ctx.reason && reason) {
    ctx.reason = reason;
  }
}

function block(ctx: ClassifierContext, reason: string): void {
  escalate(ctx, 'blocked', reason);
}

function applyStrictReadOnly(
  result: ShellClassification,
  strictReadOnly?: boolean,
): ShellClassification {
  if (!strictReadOnly || result.level === 'readonly' || result.level === 'blocked') {
    return result;
  }
  return { level: 'blocked', reason: STRICT_READONLY_REASON };
}

function depthWithinRoot(absPath: string, root: string): number {
  if (!absPath || absPath === root) return 0;
  if (!absPath.startsWith(`${root}/`)) return 0;
  return absPath.slice(root.length + 1).split('/').filter(Boolean).length;
}

/**
 * 合并多分支控制流（`if` / `case`）的可能退出目录：取同根下的最长公共祖先目录，
 * 跨根或未知时回退到 `workspaceRoot`（深度 0），保证后续 `..` 越界判定只保守不放松。
 */
function joinConservativeCwd(workspaceRoot: string, cwds: readonly string[]): string {
  if (cwds.length === 0) return workspaceRoot;
  const first = cwds[0];
  if (cwds.every((p) => p === first)) return first;

  const allInWorkspace = cwds.every((p) => isWithinPath(p, workspaceRoot));
  const allInTmp = !allInWorkspace && cwds.every((p) => isWithinPath(p, TMP_ROOT));
  if (!allInWorkspace && !allInTmp) return workspaceRoot;

  const activeRoot = allInTmp ? TMP_ROOT : workspaceRoot;
  const splitRel = (p: string): string[] =>
    p === activeRoot ? [] : p.slice(activeRoot.length + 1).split('/').filter(Boolean);

  let common = splitRel(first);
  for (let i = 1; i < cwds.length && common.length > 0; i++) {
    const segs = splitRel(cwds[i]);
    let k = 0;
    while (k < common.length && k < segs.length && common[k] === segs[k]) {
      k += 1;
    }
    common = common.slice(0, k);
  }
  return common.length === 0 ? activeRoot : `${activeRoot}/${common.join('/')}`;
}

function containsCommandSubstSyntax(text: string): boolean {
  return text.includes('$(') || text.includes('`');
}

/** 记录变量赋值或输出文本中的潜在命令替换字面量、受保护控制变量算术改写字面量与分段拼接特征（`$` + `(`）。 */
function recordTaintedLiteral(ctx: ClassifierContext, lit: string, kind: 'var' | 'output'): void {
  const isTaintedForArith =
    containsCommandSubstSyntax(lit)
    || PROTECTED_CONTROL_ENV_ARITH_MUTATION_RE.test(lit)
    || DYNAMIC_ARITH_TARGET_RE.test(lit);
  if (kind === 'var') {
    if (isTaintedForArith) ctx.taintedArithLiterals.push(lit);
    if (lit.includes('$')) ctx.hasTaintedDollarLiteral = true;
    if (lit.includes('(')) ctx.hasTaintedLParenLiteral = true;
    return;
  }
  if (isTaintedForArith) ctx.taintedOutputLiterals.push(lit);
  if (lit.includes('$')) ctx.hasOutputDollarLiteral = true;
  if (lit.includes('(')) ctx.hasOutputLParenLiteral = true;
}

/** 解码 `printf` / `echo -e` 中的 `\xHH` / `\uHHHH` / `\UHHHHHHHH` / 八进制转义，便于检出隐藏的 `$(...)` / `` `...` ``。 */
function decodePrintfNumericEscapes(text: string): string {
  return text.replace(
    /\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/g,
    (full, hex?: string, u4?: string, u8?: string, oct?: string) => {
      const code = hex !== undefined
        ? Number.parseInt(hex, 16)
        : u4 !== undefined
          ? Number.parseInt(u4, 16)
          : u8 !== undefined
            ? Number.parseInt(u8, 16)
            : Number.parseInt(oct!, 8);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return full;
      return String.fromCodePoint(code);
    },
  );
}

/** 提取 `arr[expr]` 形式中括号内的数组下标表达式。 */
function extractBracketSubscript(text: string): string | undefined {
  const open = text.indexOf('[');
  if (open === -1) return undefined;
  const close = text.lastIndexOf(']');
  if (close <= open) return text.slice(open + 1);
  return text.slice(open + 1, close);
}

/** 检测词中是否存在多个动态展开拼接（如 `"$s$p"`）或动态展开后紧跟字面 `(`（如 `"${s}(...)"`）。 */
function wordHasDynamicConcat(word: WordNode): boolean {
  let dynamicCount = 0;
  let sawDynamicBeforeLParen = false;
  const visit = (parts: readonly WordPart[]): void => {
    for (const part of parts) {
      switch (part.type) {
        case 'Literal':
        case 'SingleQuoted':
        case 'Escaped':
          if (dynamicCount > 0 && part.value.includes('(')) {
            sawDynamicBeforeLParen = true;
          }
          break;
        case 'Glob':
        case 'TildeExpansion':
          break;
        case 'DoubleQuoted':
          visit(part.parts);
          break;
        case 'BraceExpansion':
          for (const item of part.items) {
            if (item.type === 'Word') visit(item.word.parts);
          }
          break;
        case 'ParameterExpansion':
        case 'CommandSubstitution':
        case 'ArithmeticExpansion':
        case 'ProcessSubstitution':
          dynamicCount += 1;
          break;
        default:
          assertNever(part);
      }
    }
  };
  visit(word.parts);
  return dynamicCount >= 2 || sawDynamicBeforeLParen;
}
/** 收集词中静态字面文本（单引号/字面量/转义/通配符，不展开真正的 AST 命令替换），用于检测字符串注入 `$(...)`。 */
function collectWordLiteralText(word: WordNode): string {
  let out = '';
  const visit = (parts: readonly WordPart[]): void => {
    for (const part of parts) {
      switch (part.type) {
        case 'Literal':
        case 'SingleQuoted':
        case 'Escaped':
          out += part.value;
          break;
        case 'Glob':
          out += part.pattern;
          break;
        case 'DoubleQuoted':
          visit(part.parts);
          break;
        case 'BraceExpansion':
          for (const item of part.items) {
            if (item.type === 'Word') visit(item.word.parts);
          }
          break;
        case 'TildeExpansion':
        case 'ParameterExpansion':
        case 'CommandSubstitution':
        case 'ArithmeticExpansion':
        case 'ProcessSubstitution':
          break;
        default:
          assertNever(part);
      }
    }
  };
  visit(word.parts);
  return out;
}

/** 检查可能被 Bash 当作算术/下标表达式动态求值的字符串片段，防止单引号/变量藏匿 `$(...)` 或修改 `HOME` / 受保护控制环境变量绕过只读检查。 */
function inspectEmbeddedArithText(ctx: ClassifierContext, exprText: string): void {
  ctx.hasArithmeticEval = true;
  if (HOME_ARITH_MUTATION_RE.test(exprText)) {
    ctx.homeReassigned = true;
  }
  if (CDPATH_ARITH_MUTATION_RE.test(exprText)) {
    ctx.cdpathAssigned = true;
  }
  if (PROTECTED_CONTROL_ENV_ARITH_MUTATION_RE.test(exprText)) {
    escalate(ctx, 'destructiveOrDynamic');
  }
  if (DYNAMIC_ARITH_TARGET_RE.test(exprText)) {
    ctx.homeReassigned = true;
    escalate(ctx, 'destructiveOrDynamic');
  }
  if (containsCommandSubstSyntax(exprText)) {
    escalate(ctx, 'destructiveOrDynamic');
    inspectNestedScriptText(ctx, `(( ${exprText} ))`);
    return;
  }
  if (exprText.includes('=') || exprText.includes('++') || exprText.includes('--')) {
    if (ctx.depth >= MAX_NESTED_SCRIPT_DEPTH) {
      escalate(ctx, 'destructiveOrDynamic');
      return;
    }
    const prevDepth = ctx.depth;
    ctx.depth += 1;
    try {
      const innerAst = parseShellAst(`(( ${exprText} ))`).ast;
      const firstStmt = innerAst.statements.length === 1 ? innerAst.statements[0] : undefined;
      const firstPipe = firstStmt?.pipelines.length === 1 ? firstStmt.pipelines[0] : undefined;
      const firstCmd = firstPipe?.commands.length === 1 ? firstPipe.commands[0] : undefined;
      if (firstCmd?.type === 'ArithmeticCommand') {
        inspectArithmeticExpression(ctx, firstCmd.expression);
      }
    } catch {
      // 非标准算术片段（如关联数组键）无法直接解析时，已由上方正则兜底检测控制变量改写
    } finally {
      ctx.depth = prevDepth;
    }
  }
}

/** 检查 `-v` / `-R` 变量名操作数中的数组下标与动态引用（兼容 `[[ -v ... ]]` 与 `[ -v ... ]`）。 */
function inspectVarRefSubscript(ctx: ClassifierContext, word: WordNode): void {
  const ev = evaluateWord(word);
  const single = getSingleStaticValue(ev);
  if (single !== undefined) {
    const sub = extractBracketSubscript(single);
    if (sub !== undefined) {
      inspectEmbeddedArithText(ctx, sub);
    }
    return;
  }
  ctx.hasArithmeticEval = true;
  const lit = collectWordLiteralText(word);
  const sub = extractBracketSubscript(lit);
  if (sub !== undefined) {
    inspectEmbeddedArithText(ctx, sub);
  } else if (containsCommandSubstSyntax(lit)) {
    inspectEmbeddedArithText(ctx, lit);
  }
}

/** 校验初始 `cwd` 是否合法并落在当前会话工作区内；越界时返回清晰的阻断原因。 */
/** 全局作用域的初始 `cwd`：相对路径基于当前会话工作区，绝对 / `~` 路径可指向任意 VFS 目录。 */
function validateGlobalInitialCwd(
  sessionRoot: string,
  cwd?: string,
): { ok: true; resolvedCwd: string } | { ok: false; reason: string } {
  if (cwd === undefined || cwd === '') return { ok: true, resolvedCwd: sessionRoot };
  if (cwd.includes('\0') || hasForbiddenPathSegment(cwd)) {
    return { ok: false, reason: `Working directory contains forbidden path segment: ${cwd}` };
  }
  const abs = cwd.startsWith('/') || cwd === '~' || cwd.startsWith('~/');
  return { ok: true, resolvedCwd: normalizePath(abs ? cwd : `${sessionRoot}/${cwd}`) };
}

function validateInitialCwd(
  sessionId: string,
  workspaceRoot: string,
  cwd?: string,
): { ok: true; resolvedCwd: string } | { ok: false; reason: string } {
  if (cwd === undefined || cwd === '') {
    return { ok: true, resolvedCwd: workspaceRoot };
  }
  if (cwd.includes('\0') || hasForbiddenPathSegment(cwd)) {
    return { ok: false, reason: `Working directory contains forbidden path segment: ${cwd}` };
  }
  if (isProtectedCebianPath(cwd)) {
    return { ok: false, reason: `Working directory targets protected Cebian directory: ${cwd}` };
  }
  const abs = cwd.startsWith('/') || cwd === '~' || cwd.startsWith('~/');
  if (abs) {
    const norm = normalizePath(cwd);
    if (norm.startsWith(`${WORKSPACES_ROOT}/`) && !isWithinPath(norm, workspaceRoot)) {
      return { ok: false, reason: `Working directory targets another session workspace: ${cwd}` };
    }
  }
  try {
    return { ok: true, resolvedCwd: resolveSessionWorkspacePath(sessionId, cwd) };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : `Working directory escapes session workspace: ${cwd}`,
    };
  }
}

/** 全局作用域的静态路径校验：允许任意 VFS 路径，仅拦截非法路径与删除 / 改名系统初始目录本身。 */
function checkGlobalStaticPath(
  ctx: ClassifierContext,
  rawPath: string,
  options: { allowDevNull?: boolean; forbidRootRemoval?: boolean },
): 'workspace' | 'tmp' | 'devNull' | 'blocked' {
  if (rawPath === DEV_NULL) {
    if (options.allowDevNull) return 'devNull';
    block(ctx, `Operation on ${DEV_NULL} is blocked.`);
    return 'blocked';
  }
  if (rawPath.startsWith('~') && rawPath !== '~' && !rawPath.startsWith('~/')) {
    block(ctx, `Unsupported tilde path: ${rawPath}`);
    return 'blocked';
  }
  const abs = rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('/')
    ? normalizePath(rawPath)
    : normalizePath(`${ctx.currentCwd}/${rawPath}`);
  if (hasForbiddenPathSegment(abs)) {
    block(ctx, `Path contains forbidden segment: ${rawPath}`);
    return 'blocked';
  }
  if (abs === '/dev' || abs.startsWith('/dev/')) {
    block(ctx, `Device paths are not available: ${rawPath}`);
    return 'blocked';
  }
  if (options.forbidRootRemoval && isSystemVfsPath(abs)) {
    block(ctx, `System directory cannot be removed or renamed: ${rawPath}`);
    return 'blocked';
  }
  return isWithinPath(abs, TMP_ROOT) ? 'tmp' : 'workspace';
}

/**
 * 校验单个静态路径是否落在沙箱允许范围（当前会话工作区、`/tmp` 或受限 `/dev/null`）内。
 * 越界、受保护目录、跨会话路径或非法段直接升级为 `blocked`。
 */
function checkStaticPathBoundary(
  ctx: ClassifierContext,
  rawPath: string,
  options: {
    allowDevNull?: boolean;
    allowDash?: boolean;
    forbidRootRemoval?: boolean;
    isTildeExpansion?: boolean;
  } = {},
): 'workspace' | 'tmp' | 'devNull' | 'dash' | 'blocked' {
  if (rawPath === '') return 'workspace';
  if (options.allowDash && rawPath === '-') return 'dash';

  if (rawPath.includes('\0') || hasForbiddenPathSegment(rawPath)) {
    block(ctx, `Path contains forbidden segment or NUL byte: ${rawPath}`);
    return 'blocked';
  }
  if (ctx.globalScope) {
    return checkGlobalStaticPath(ctx, rawPath, options);
  }
  if (rawPath.startsWith('~\\')) {
    block(ctx, `Path escapes session workspace: ${rawPath}`);
    return 'blocked';
  }

  // 字面 `/dev/null` 仅在允许作为只读源或丢弃重定向目标时放行，禁止对其删除/改名/改权。
  if (rawPath === DEV_NULL) {
    if (options.allowDevNull) return 'devNull';
    block(ctx, `Operation on ${DEV_NULL} is blocked.`);
    return 'blocked';
  }

  // `~` 与 `~/...`：`~/.cebian/*` 永远按 Cebian 受保护目录拦截；
  // 仅未加引号的 `TildeExpansion` 在运行期展开为 `$HOME`（且仅在 `HOME` 未改写时等价于 `workspaceRoot`）；
  // 加引号的 `"~/..."` 不会被 Shell 展开，会在适配器中按字面 `~/` 归一化到 `/home/user/...` 并越界。
  if (rawPath === '~' || rawPath.startsWith('~/')) {
    if (isProtectedCebianPath(rawPath)) {
      block(ctx, `Access to protected Cebian directory is blocked: ${rawPath}`);
      return 'blocked';
    }
    if (!options.isTildeExpansion) {
      block(ctx, `Quoted tilde path is outside allowed session workspace: ${rawPath}`);
      return 'blocked';
    }
    const rel = rawPath === '~' ? '' : rawPath.slice(1).replace(/^\/+/, '');
    if (rel && escapesRootViaDotDot(rel, ctx.workspaceRoot, 0)) {
      block(ctx, `Path escapes session workspace via '..': ${rawPath}`);
      return 'blocked';
    }
    if (ctx.homeReassigned) {
      escalate(ctx, 'destructiveOrDynamic');
      return 'workspace';
    }
    const mapped = rel ? normalizePath(`${ctx.workspaceRoot}/${rel}`) : ctx.workspaceRoot;
    if (hasForbiddenPathSegment(mapped) || !isWithinPath(mapped, ctx.workspaceRoot)) {
      block(ctx, `Path escapes session workspace: ${rawPath}`);
      return 'blocked';
    }
    if (options.forbidRootRemoval && mapped === ctx.workspaceRoot) {
      block(ctx, `Destructive operation on session workspace root is blocked: ${rawPath}`);
      return 'blocked';
    }
    return 'workspace';
  }

  if (rawPath.startsWith('~')) {
    block(ctx, `Access outside session workspace is blocked: ${rawPath}`);
    return 'blocked';
  }

  if (rawPath.startsWith('/')) {
    const norm = normalizePath(rawPath);
    if (hasForbiddenPathSegment(norm)) {
      block(ctx, `Path contains forbidden segment: ${rawPath}`);
      return 'blocked';
    }
    if (isProtectedCebianPath(norm)) {
      block(ctx, `Access to protected Cebian directory is blocked: ${rawPath}`);
      return 'blocked';
    }
    if (isWithinPath(norm, ctx.workspaceRoot)) {
      if (escapesRootViaDotDot(rawPath, ctx.workspaceRoot, 0)) {
        block(ctx, `Path traverses outside session workspace: ${rawPath}`);
        return 'blocked';
      }
      if (options.forbidRootRemoval && norm === ctx.workspaceRoot) {
        block(ctx, `Destructive operation on session workspace root is blocked: ${rawPath}`);
        return 'blocked';
      }
      return 'workspace';
    }
    if (norm.startsWith(`${WORKSPACES_ROOT}/`)) {
      block(ctx, `Access to another session workspace is blocked: ${rawPath}`);
      return 'blocked';
    }
    if (isWithinPath(norm, TMP_ROOT)) {
      if (escapesRootViaDotDot(rawPath, TMP_ROOT, 0)) {
        block(ctx, `Path traverses outside /tmp: ${rawPath}`);
        return 'blocked';
      }
      if (options.forbidRootRemoval && norm === TMP_ROOT) {
        block(ctx, `Destructive operation on /tmp root is blocked: ${rawPath}`);
        return 'blocked';
      }
      return 'tmp';
    }
    block(ctx, `Path is outside allowed session workspace: ${rawPath}`);
    return 'blocked';
  }

  // 相对路径：基于当前追踪的 `cwd` 校验 `..` 是否弹出活动根目录。
  const inTmp = isWithinPath(ctx.currentCwd, TMP_ROOT);
  const activeRoot = inTmp ? TMP_ROOT : ctx.workspaceRoot;
  const baseDepth = depthWithinRoot(ctx.currentCwd, activeRoot);

  if (escapesRootViaDotDot(rawPath, activeRoot, baseDepth)) {
    block(ctx, `Path escapes session workspace via '..': ${rawPath}`);
    return 'blocked';
  }
  const resolved = normalizePath(`${ctx.currentCwd}/${rawPath}`);
  if (hasForbiddenPathSegment(resolved) || !isWithinPath(resolved, activeRoot)) {
    block(ctx, `Path escapes session workspace: ${rawPath}`);
    return 'blocked';
  }
  if (options.forbidRootRemoval && (resolved === ctx.workspaceRoot || resolved === TMP_ROOT)) {
    block(ctx, `Destructive operation on root directory is blocked: ${rawPath}`);
    return 'blocked';
  }
  return inTmp ? 'tmp' : 'workspace';
}

/** 对动态词（含 `$VAR` / `$(...)` 等）的静态前缀与静态段做越界/受保护目录预检。 */
function checkDynamicPathHint(
  ctx: ClassifierContext,
  evaluated: Extract<EvaluatedWord, { kind: 'dynamic' }>,
  options: { allowArbitraryAbsoluteNonPath?: boolean } = {},
): void {
  for (const seg of evaluated.staticSegments) {
    if (seg.includes('\0') || hasForbiddenPathSegment(seg)) {
      block(ctx, `Dynamic path contains forbidden segment: ${seg}`);
      return;
    }
  }
  // 全局作用域下动态路径可指向任意 VFS 位置；系统目录保护由运行期适配器兜底。
  if (ctx.globalScope) return;

  // `$HOME` 在运行期绑定到 `workspaceRoot`（深度 0），未重赋值时 `$HOME/../...` 必定越界；
  // 一旦 `HOME` 被改写或清除，则无法静态确定 `$HOME/...` 边界，保守升级。
  if (evaluated.homeSuffix !== undefined) {
    if (!ctx.homeReassigned) {
      const suffix = evaluated.homeSuffix;
      if (suffix.startsWith('/') || suffix === '') {
        const rel = suffix.replace(/^\/+/, '');
        if (rel && escapesRootViaDotDot(rel, ctx.workspaceRoot, 0)) {
          block(ctx, `Path escapes session workspace via '..': $HOME${suffix}`);
          return;
        }
      }
    } else if (!options.allowArbitraryAbsoluteNonPath) {
      escalate(ctx, 'destructiveOrDynamic');
    }
  }

  const prefix = evaluated.staticPrefix;
  if (!prefix) return;

  if (prefix.startsWith('~\\')) {
    block(ctx, `Path escapes session workspace: ${prefix}`);
    return;
  }
  if (isProtectedCebianPath(prefix)) {
    block(ctx, `Access to protected Cebian directory is blocked: ${prefix}`);
    return;
  }
  if (prefix === '~' || prefix.startsWith('~/')) {
    if (!evaluated.hasLeadingTildeExpansion) {
      if (!options.allowArbitraryAbsoluteNonPath) {
        block(ctx, `Quoted tilde path is outside allowed session workspace: ${prefix}`);
      }
      return;
    }
    const rel = prefix === '~' ? '' : prefix.slice(1).replace(/^\/+/, '');
    if (rel && escapesRootViaDotDot(rel, ctx.workspaceRoot, 0)) {
      block(ctx, `Path escapes session workspace via '..': ${prefix}`);
      return;
    }
    if (ctx.homeReassigned && !options.allowArbitraryAbsoluteNonPath) {
      escalate(ctx, 'destructiveOrDynamic');
    }
    return;
  }
  if (prefix.startsWith('~')) {
    if (!options.allowArbitraryAbsoluteNonPath) {
      block(ctx, `Access outside session workspace is blocked: ${prefix}`);
    }
    return;
  }
  if (prefix.startsWith(`${WORKSPACES_ROOT}/`)) {
    const rest = prefix.slice(WORKSPACES_ROOT.length + 1);
    const slash = rest.indexOf('/');
    if (slash > 0) {
      const targetSession = rest.slice(0, slash);
      if (targetSession !== ctx.sessionId) {
        block(ctx, `Access to another session workspace is blocked: ${prefix}`);
        return;
      }
    } else if (rest.length > 0 && !ctx.sessionId.startsWith(rest)) {
      block(ctx, `Access to another session workspace is blocked: ${prefix}`);
      return;
    }
  }
  if (prefix.startsWith('/') && !options.allowArbitraryAbsoluteNonPath) {
    const firstSeg = prefix.split('/')[1] ?? '';
    if (
      firstSeg
      && firstSeg !== 'workspaces'
      && firstSeg !== 'tmp'
      && firstSeg !== 'dev'
      && prefix.indexOf('/', 1) !== -1
    ) {
      block(ctx, `Path is outside allowed session workspace: ${prefix}`);
      return;
    }
  }
  const activeRoot = isWithinPath(ctx.currentCwd, TMP_ROOT) ? TMP_ROOT : ctx.workspaceRoot;
  const baseDepth = depthWithinRoot(ctx.currentCwd, activeRoot);
  if (escapesRootViaDotDot(prefix, activeRoot, baseDepth)) {
    block(ctx, `Path escapes session workspace via '..': ${prefix}`);
  }
}

function checkEvaluatedPath(
  ctx: ClassifierContext,
  evaluated: EvaluatedWord,
  options: { allowDevNull?: boolean; allowDash?: boolean; forbidRootRemoval?: boolean } = {},
): 'workspace' | 'tmp' | 'devNull' | 'dash' | 'dynamic' | 'blocked' {
  if (evaluated.kind === 'dynamic') {
    checkDynamicPathHint(ctx, evaluated);
    return ctx.level === 'blocked' ? 'blocked' : 'dynamic';
  }
  let lastKind: 'workspace' | 'tmp' | 'devNull' | 'dash' | 'blocked' = 'workspace';
  for (const val of evaluated.values) {
    const kind = checkStaticPathBoundary(ctx, val, {
      ...options,
      isTildeExpansion: evaluated.hasLeadingTildeExpansion,
    });
    if (kind === 'blocked') return 'blocked';
    lastKind = kind;
  }
  return lastKind;
}

/** 校验形如 `HOME=VALUE` 赋值的右值路径（用于 `export`/`declare`/`env`）。 */
function checkVarRhsPath(ctx: ClassifierContext, ev: EvaluatedWord): void {
  if (ev.kind === 'static') {
    for (const val of ev.values) {
      const eqIdx = val.indexOf('=');
      if (eqIdx === -1) continue;
      checkStaticPathBoundary(ctx, val.slice(eqIdx + 1), {
        isTildeExpansion: ev.hasTildeAfterEquals,
      });
    }
    return;
  }
  const eqIdx = ev.staticPrefix.indexOf('=');
  const rhsPrefix = eqIdx === -1 ? '' : ev.staticPrefix.slice(eqIdx + 1);
  checkDynamicPathHint(ctx, {
    kind: 'dynamic',
    staticPrefix: rhsPrefix,
    staticSegments: ev.staticSegments,
    hasLeadingTildeExpansion: ev.hasTildeAfterEquals,
  });
}

/** 校验 `CDPATH` 冒号分隔的目录列表（支持独立值与 `CDPATH=...` 形式），拦截受保护/越界根目录。 */
function checkCdpathValue(ctx: ClassifierContext, ev: EvaluatedWord, hasEqualsPrefix = false): void {
  if (ev.kind === 'static') {
    for (const raw of ev.values) {
      const rhs = hasEqualsPrefix ? raw.slice(raw.indexOf('=') + 1) : raw;
      for (const entry of rhs.split(':')) {
        if (!entry || entry === '.') continue;
        checkStaticPathBoundary(ctx, entry, {
          isTildeExpansion: entry.startsWith('~') && (hasEqualsPrefix ? ev.hasTildeAfterEquals : ev.hasLeadingTildeExpansion),
        });
      }
    }
    return;
  }
  const rhsPrefix = hasEqualsPrefix
    ? (ev.staticPrefix.includes('=') ? ev.staticPrefix.slice(ev.staticPrefix.indexOf('=') + 1) : '')
    : ev.staticPrefix;
  const entries = rhsPrefix.split(':');
  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx];
    if (!entry || entry === '.') continue;
    if (idx < entries.length - 1) {
      checkStaticPathBoundary(ctx, entry);
    } else {
      checkDynamicPathHint(ctx, {
        kind: 'dynamic',
        staticPrefix: entry,
        staticSegments: ev.staticSegments,
        hasLeadingTildeExpansion: idx === 0 && (hasEqualsPrefix ? ev.hasTildeAfterEquals : ev.hasLeadingTildeExpansion),
      });
    }
  }
}

/**
 * 对 `for` 循环非 `HOME` 迭代词做安全预检：允许 `/api/v1` 等常规斜杠前缀非路径字面量，
 * 同时继续拦截受保护 Cebian 目录、跨会话路径、原型链污染段与 `..` 越界穿越。
 */
function checkForWordPathHazard(ctx: ClassifierContext, evaluated: EvaluatedWord): void {
  if (evaluated.kind === 'dynamic') {
    checkDynamicPathHint(ctx, evaluated, { allowArbitraryAbsoluteNonPath: true });
    return;
  }
  const inTmp = isWithinPath(ctx.currentCwd, TMP_ROOT);
  const activeRoot = inTmp ? TMP_ROOT : ctx.workspaceRoot;
  const baseDepth = depthWithinRoot(ctx.currentCwd, activeRoot);

  for (const val of evaluated.values) {
    if (val.includes('\0') || hasForbiddenPathSegment(val)) {
      block(ctx, `Path contains forbidden segment or NUL byte: ${val}`);
      return;
    }
    if (val.startsWith('~\\')) {
      block(ctx, `Path escapes session workspace: ${val}`);
      return;
    }
    if (ctx.globalScope) continue;
    if (isProtectedCebianPath(val)) {
      block(ctx, `Access to protected Cebian directory is blocked: ${val}`);
      return;
    }
    if (val === '~' || val.startsWith('~/')) {
      const rel = val === '~' ? '' : val.slice(1).replace(/^\/+/, '');
      if (rel && escapesRootViaDotDot(rel, ctx.workspaceRoot, 0)) {
        block(ctx, `Path escapes session workspace via '..': ${val}`);
        return;
      }
      continue;
    }
    if (val.startsWith('/')) {
      const norm = normalizePath(val);
      if (hasForbiddenPathSegment(norm)) {
        block(ctx, `Path contains forbidden segment: ${val}`);
        return;
      }
      if (isProtectedCebianPath(norm)) {
        block(ctx, `Access to protected Cebian directory is blocked: ${val}`);
        return;
      }
      if (norm.startsWith(`${WORKSPACES_ROOT}/`) && !isWithinPath(norm, ctx.workspaceRoot)) {
        block(ctx, `Access to another session workspace is blocked: ${val}`);
        return;
      }
      if (val.includes('..')) {
        if (isWithinPath(norm, ctx.workspaceRoot)) {
          if (escapesRootViaDotDot(val, ctx.workspaceRoot, 0)) {
            block(ctx, `Path traverses outside session workspace: ${val}`);
            return;
          }
        } else if (isWithinPath(norm, TMP_ROOT)) {
          if (escapesRootViaDotDot(val, TMP_ROOT, 0)) {
            block(ctx, `Path traverses outside /tmp: ${val}`);
            return;
          }
        } else {
          block(ctx, `Path traverses outside session workspace: ${val}`);
          return;
        }
      }
      continue;
    }
    if (val.includes('..') && escapesRootViaDotDot(val, activeRoot, baseDepth)) {
      block(ctx, `Path escapes session workspace via '..': ${val}`);
      return;
    }
  }
}

/** 扫描未知命令 / 显式路径命令 / 动态命令 / 用户函数的参数列表，捕获受保护目录、跨会话与越界路径提示。 */
function scanOpaqueCommandArgs(ctx: ClassifierContext, args: readonly WordNode[]): void {
  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    if (ev.kind === 'static') {
      for (const val of ev.values) {
        if (
          val.includes('\0')
          || hasForbiddenPathSegment(val)
          || val.startsWith('/')
          || val.startsWith('~')
          || val.includes('..')
        ) {
          checkStaticPathBoundary(ctx, val, {
            allowDevNull: true,
            isTildeExpansion: ev.hasLeadingTildeExpansion,
          });
          continue;
        }
        const eqIdx = val.indexOf('=');
        if (eqIdx !== -1) {
          const rhs = val.slice(eqIdx + 1);
          if (rhs.startsWith('/') || rhs.startsWith('~') || rhs.includes('..') || hasForbiddenPathSegment(rhs)) {
            checkStaticPathBoundary(ctx, rhs, {
              allowDevNull: true,
              isTildeExpansion: ev.hasTildeAfterEquals,
            });
          }
        }
      }
    } else {
      checkDynamicPathHint(ctx, ev);
      const eqIdx = ev.staticPrefix.indexOf('=');
      if (eqIdx !== -1) {
        checkDynamicPathHint(ctx, {
          kind: 'dynamic',
          staticPrefix: ev.staticPrefix.slice(eqIdx + 1),
          staticSegments: ev.staticSegments,
          hasLeadingTildeExpansion: ev.hasTildeAfterEquals,
        });
      }
    }
  }
}

/** 静态求值 `WordNode`，并在遇到花括号静态集合时展开受限候选列表（≤ 64 项）。 */
function evaluateWord(word: WordNode): EvaluatedWord {
  let combinations: string[] = [''];
  let hasGlob = false;
  let dynamic = false;
  let staticPrefix = '';
  let prefixOpen = true;
  let sawAnyPart = false;
  let homeSuffixOpen = false;
  let homeSuffix: string | undefined;
  let hasLeadingTildeExpansion = false;
  let hasTildeAfterEquals = false;
  let lastLiteralEndedWithEquals = false;
  const staticSegments: string[] = [];

  const appendLiteral = (text: string): void => {
    sawAnyPart = true;
    staticSegments.push(text);
    if (prefixOpen) staticPrefix += text;
    if (homeSuffixOpen && homeSuffix !== undefined) homeSuffix += text;
    if (!dynamic) {
      combinations = combinations.map((base) => base + text);
    }
  };

  const markDynamic = (isLeadingHome = false): void => {
    if (isLeadingHome && !sawAnyPart) {
      homeSuffix = '';
      homeSuffixOpen = true;
    } else {
      homeSuffixOpen = false;
    }
    sawAnyPart = true;
    dynamic = true;
    prefixOpen = false;
  };

  const visitParts = (parts: readonly WordPart[], inQuotes: boolean): void => {
    for (const part of parts) {
      switch (part.type) {
        case 'Literal':
          lastLiteralEndedWithEquals = !inQuotes && part.value.endsWith('=');
          appendLiteral(part.value);
          break;
        case 'SingleQuoted':
        case 'Escaped':
          lastLiteralEndedWithEquals = false;
          appendLiteral(part.value);
          break;
        case 'TildeExpansion':
          if (!inQuotes && !part.user) {
            if (!sawAnyPart) {
              hasLeadingTildeExpansion = true;
            } else if (lastLiteralEndedWithEquals) {
              hasTildeAfterEquals = true;
            }
          }
          lastLiteralEndedWithEquals = false;
          appendLiteral(part.user ? `~${part.user}` : '~');
          break;
        case 'Glob':
          lastLiteralEndedWithEquals = false;
          hasGlob = true;
          appendLiteral(part.pattern);
          break;
        case 'DoubleQuoted':
          lastLiteralEndedWithEquals = false;
          visitParts(part.parts, true);
          break;
        case 'BraceExpansion': {
          lastLiteralEndedWithEquals = false;
          if (dynamic) {
            homeSuffixOpen = false;
            break;
          }
          const itemValues: string[] = [];
          let allStatic = true;
          for (const item of part.items) {
            if (item.type !== 'Word') {
              allStatic = false;
              break;
            }
            const sub = evaluateWord(item.word);
            if (sub.kind !== 'static') {
              allStatic = false;
              break;
            }
            if (sub.hasGlob) hasGlob = true;
            itemValues.push(...sub.values);
            if (itemValues.length > MAX_BRACE_EXPANSIONS) {
              allStatic = false;
              break;
            }
          }
          if (!allStatic || combinations.length * itemValues.length > MAX_BRACE_EXPANSIONS) {
            markDynamic();
            break;
          }
          sawAnyPart = true;
          prefixOpen = false;
          homeSuffixOpen = false;
          const next: string[] = [];
          for (const base of combinations) {
            for (const suffix of itemValues) {
              next.push(base + suffix);
            }
          }
          combinations = next;
          break;
        }
        case 'ParameterExpansion':
          lastLiteralEndedWithEquals = false;
          markDynamic(part.parameter === 'HOME' && !part.operation);
          break;
        case 'CommandSubstitution':
        case 'ArithmeticExpansion':
        case 'ProcessSubstitution':
          lastLiteralEndedWithEquals = false;
          markDynamic();
          break;
        default:
          assertNever(part);
      }
    }
  };

  visitParts(word.parts, false);
  const tildeFlags = {
    ...(hasLeadingTildeExpansion ? { hasLeadingTildeExpansion: true } : {}),
    ...(hasTildeAfterEquals ? { hasTildeAfterEquals: true } : {}),
  };
  if (dynamic) {
    return homeSuffix !== undefined
      ? { kind: 'dynamic', staticPrefix, staticSegments, homeSuffix, ...tildeFlags }
      : { kind: 'dynamic', staticPrefix, staticSegments, ...tildeFlags };
  }
  return { kind: 'static', values: combinations, hasGlob, ...tildeFlags };
}

function getSingleStaticValue(evaluated: EvaluatedWord): string | undefined {
  if (evaluated.kind === 'static' && evaluated.values.length === 1 && !evaluated.hasGlob) {
    return evaluated.values[0];
  }
  return undefined;
}

// ─── 深度 AST 嵌套展开检查（命令替换 / 进程替换 / 参数运算 / 算术表达式） ───

function inspectNestedScriptText(ctx: ClassifierContext, scriptText: string): void {
  if (ctx.depth >= MAX_NESTED_SCRIPT_DEPTH) {
    escalate(ctx, 'destructiveOrDynamic');
    return;
  }
  let innerAst: ScriptNode;
  try {
    innerAst = parseShellAst(scriptText).ast;
  } catch {
    escalate(ctx, 'destructiveOrDynamic');
    return;
  }
  const prevDepth = ctx.depth;
  const savedCwd = ctx.currentCwd;
  ctx.depth += 1;
  try {
    visitScript(ctx, innerAst);
  } finally {
    ctx.depth = prevDepth;
    ctx.currentCwd = savedCwd;
  }
}

function inspectArithmeticExpression(
  ctx: ClassifierContext,
  node: { expression: ArithExpr; originalText?: string },
): void {
  if (node.originalText && DYNAMIC_ARITH_TARGET_RE.test(node.originalText)) {
    ctx.homeReassigned = true;
    escalate(ctx, 'destructiveOrDynamic');
  }
  inspectArithExpr(ctx, node.expression);
}

function inspectArithExpr(ctx: ClassifierContext, expr: ArithExpr): void {
  switch (expr.type) {
    case 'ArithCommandSubst':
      inspectNestedScriptText(ctx, expr.command);
      return;
    case 'ArithBracedExpansion': {
      const assignMatch = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?:?=/.exec(expr.content);
      const assignVar = assignMatch?.[1];
      const assignsHome = assignVar === 'HOME';
      const assignsCdpath = assignVar === 'CDPATH';
      const assignsProtectedControl = assignVar !== undefined && isProtectedControlEnvVar(assignVar);
      if (assignsHome) {
        ctx.homeReassigned = true;
      } else if (assignsCdpath) {
        ctx.cdpathAssigned = true;
      } else if (assignsProtectedControl) {
        escalate(ctx, 'destructiveOrDynamic');
      }
      if (containsCommandSubstSyntax(expr.content) || expr.content.startsWith('!')) {
        escalate(ctx, 'destructiveOrDynamic');
      }
      // 对一切非常规标识符展开（嵌套 `${x:-${BASH_ENV:=...}}`、下标 `${a[IFS=0]}`、切片 `${x:IFS=0:1}`、间接展开等）
      // 统一交给完整参数展开解析器检查，消除顶层正则盲区。
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(expr.content)) {
        inspectNestedScriptText(ctx, `: "\${${expr.content}}"`);
      }
      return;
    }
    case 'ArithSyntaxError':
    case 'ArithDoubleSubscript':
    case 'ArithNumberSubscript':
      escalate(ctx, 'destructiveOrDynamic');
      return;
    case 'ArithBinary':
      inspectArithExpr(ctx, expr.left);
      inspectArithExpr(ctx, expr.right);
      return;
    case 'ArithUnary':
      if (expr.operator === '++' || expr.operator === '--') {
        if (expr.operand.type === 'ArithVariable') {
          if (expr.operand.hasDollarPrefix) {
            ctx.homeReassigned = true;
            escalate(ctx, 'destructiveOrDynamic');
          } else if (expr.operand.name === 'HOME') {
            ctx.homeReassigned = true;
          } else if (expr.operand.name === 'CDPATH') {
            ctx.cdpathAssigned = true;
          } else if (isProtectedControlEnvVar(expr.operand.name)) {
            escalate(ctx, 'destructiveOrDynamic');
          }
        } else if (expr.operand.type === 'ArithArrayElement') {
          if (expr.operand.array === 'HOME') {
            ctx.homeReassigned = true;
          } else if (expr.operand.array === 'CDPATH') {
            ctx.cdpathAssigned = true;
          } else if (isProtectedControlEnvVar(expr.operand.array)) {
            escalate(ctx, 'destructiveOrDynamic');
          }
        } else if (
          expr.operand.type === 'ArithDynamicElement'
          || expr.operand.type === 'ArithConcat'
          || expr.operand.type === 'ArithBracedExpansion'
        ) {
          ctx.homeReassigned = true;
          escalate(ctx, 'destructiveOrDynamic');
        }
      }
      inspectArithExpr(ctx, expr.operand);
      return;
    case 'ArithTernary':
      inspectArithExpr(ctx, expr.condition);
      inspectArithExpr(ctx, expr.consequent);
      inspectArithExpr(ctx, expr.alternate);
      return;
    case 'ArithAssignment':
      if (expr.variable === 'HOME') {
        ctx.homeReassigned = true;
      } else if (expr.variable === 'CDPATH') {
        ctx.cdpathAssigned = true;
      } else if (expr.variable.startsWith('$') || isProtectedControlEnvVar(expr.variable)) {
        if (expr.variable.startsWith('$')) ctx.homeReassigned = true;
        escalate(ctx, 'destructiveOrDynamic');
      }
      if (expr.subscript) inspectArithExpr(ctx, expr.subscript);
      inspectArithExpr(ctx, expr.value);
      return;
    case 'ArithDynamicAssignment':
      ctx.homeReassigned = true;
      escalate(ctx, 'destructiveOrDynamic');
      inspectArithExpr(ctx, expr.target);
      if (expr.subscript) inspectArithExpr(ctx, expr.subscript);
      inspectArithExpr(ctx, expr.value);
      return;
    case 'ArithDynamicElement':
      inspectArithExpr(ctx, expr.nameExpr);
      inspectArithExpr(ctx, expr.subscript);
      return;
    case 'ArithGroup':
    case 'ArithNested':
      inspectArithExpr(ctx, expr.expression);
      return;
    case 'ArithArrayElement':
      if (expr.index) inspectArithExpr(ctx, expr.index);
      return;
    case 'ArithConcat':
      for (const part of expr.parts) inspectArithExpr(ctx, part);
      return;
    case 'ArithDynamicBase':
      if (containsCommandSubstSyntax(expr.baseExpr)) {
        escalate(ctx, 'destructiveOrDynamic');
        inspectNestedScriptText(ctx, `: "\${${expr.baseExpr}}"`);
      }
      if (containsCommandSubstSyntax(expr.value)) {
        inspectEmbeddedArithText(ctx, expr.value);
      }
      return;
    case 'ArithDynamicNumber':
      if (containsCommandSubstSyntax(expr.prefix)) {
        escalate(ctx, 'destructiveOrDynamic');
        inspectNestedScriptText(ctx, `: "\${${expr.prefix}}"`);
      }
      if (containsCommandSubstSyntax(expr.suffix)) {
        inspectEmbeddedArithText(ctx, expr.suffix);
      }
      return;
    case 'ArithVariable':
    case 'ArithSpecialVar':
      if (expr.name === '_') {
        ctx.hasOutputCapture = true;
      }
      return;
    case 'ArithNumber':
    case 'ArithSingleQuote':
      return;
    default:
      assertNever(expr);
  }
}

function inspectWordExpansions(ctx: ClassifierContext, word: WordNode): void {
  const visitParts = (parts: readonly WordPart[]): void => {
    for (const part of parts) {
      switch (part.type) {
        case 'Literal':
        case 'SingleQuoted':
        case 'Escaped':
        case 'TildeExpansion':
        case 'Glob':
          break;
        case 'DoubleQuoted':
          visitParts(part.parts);
          break;
        case 'CommandSubstitution': {
          ctx.hasOutputCapture = true;
          const savedCwd = ctx.currentCwd;
          visitScript(ctx, part.body);
          ctx.currentCwd = savedCwd;
          break;
        }
        case 'ProcessSubstitution': {
          ctx.hasOutputCapture = true;
          const savedCwd = ctx.currentCwd;
          visitScript(ctx, part.body);
          ctx.currentCwd = savedCwd;
          break;
        }
        case 'ArithmeticExpansion':
          ctx.hasArithmeticEval = true;
          inspectArithmeticExpression(ctx, part.expression);
          break;
        case 'BraceExpansion':
          for (const item of part.items) {
            if (item.type === 'Word') inspectWordExpansions(ctx, item.word);
          }
          break;
        case 'ParameterExpansion': {
          if (part.parameter === '_' || part.parameter.startsWith('_[')) {
            ctx.hasOutputCapture = true;
          }
          const subscript = extractBracketSubscript(part.parameter);
          if (subscript !== undefined) {
            inspectEmbeddedArithText(ctx, subscript);
          }
          if (containsCommandSubstSyntax(part.parameter)) {
            escalate(ctx, 'destructiveOrDynamic');
          }
          const op = part.operation;
          if (!op) break;
          if (op.type === 'AssignDefault') {
            const paramBase = part.parameter.split('[')[0];
            if (paramBase === 'HOME') {
              checkEvaluatedPath(ctx, evaluateWord(op.word));
              ctx.homeReassigned = true;
            } else if (paramBase === 'CDPATH') {
              checkCdpathValue(ctx, evaluateWord(op.word));
              ctx.cdpathAssigned = true;
            } else if (isProtectedControlEnvVar(paramBase)) {
              if (paramBase === 'BASH_ENV' || paramBase === 'ENV') {
                checkEvaluatedPath(ctx, evaluateWord(op.word));
              }
              escalate(ctx, 'destructiveOrDynamic');
            }
          }
          inspectParameterOp(ctx, op);
          break;
        }
        default:
          assertNever(part);
      }
    }
  };
  visitParts(word.parts);
}

function inspectParameterOp(
  ctx: ClassifierContext,
  op: NonNullable<Extract<WordPart, { type: 'ParameterExpansion' }>['operation']>,
): void {
  switch (op.type) {
    case 'DefaultValue':
    case 'AssignDefault':
    case 'UseAlternative':
      inspectWordExpansions(ctx, op.word);
      return;
    case 'ErrorIfUnset':
      if (op.word) inspectWordExpansions(ctx, op.word);
      return;
    case 'PatternRemoval':
      inspectWordExpansions(ctx, op.pattern);
      return;
    case 'PatternReplacement':
      inspectWordExpansions(ctx, op.pattern);
      if (op.replacement) inspectWordExpansions(ctx, op.replacement);
      return;
    case 'CaseModification':
      if (op.pattern) inspectWordExpansions(ctx, op.pattern);
      return;
    case 'Substring':
      ctx.hasArithmeticEval = true;
      inspectArithmeticExpression(ctx, op.offset);
      if (op.length) inspectArithmeticExpression(ctx, op.length);
      return;
    case 'Indirection':
      ctx.hasArithmeticEval = true;
      escalate(ctx, 'destructiveOrDynamic');
      if (op.innerOp) inspectParameterOp(ctx, op.innerOp);
      return;
    case 'BadSubstitution':
    case 'LengthSliceError':
      escalate(ctx, 'destructiveOrDynamic');
      return;
    case 'Length':
    case 'Transform':
    case 'ArrayKeys':
    case 'VarNamePrefix':
      return;
    default:
      assertNever(op);
  }
}

// ─── 重定向检查 ───

function inspectRedirections(ctx: ClassifierContext, redirections: readonly RedirectionNode[]): void {
  for (const redir of redirections) {
    if (redir.fdVariable) {
      const fdVarBase = redir.fdVariable.split('[')[0];
      if (fdVarBase === 'HOME') {
        ctx.homeReassigned = true;
      } else if (fdVarBase === 'CDPATH') {
        ctx.cdpathAssigned = true;
      } else if (isProtectedControlEnvVar(fdVarBase)) {
        escalate(ctx, 'destructiveOrDynamic');
      }
      const fdSub = extractBracketSubscript(redir.fdVariable);
      if (fdSub !== undefined) {
        inspectEmbeddedArithText(ctx, fdSub);
      }
    }

    if (redir.target.type === 'HereDoc') {
      const heredoc: HereDocNode = redir.target;
      if (!heredoc.quoted) {
        inspectWordExpansions(ctx, heredoc.content);
      }
      const lit = collectWordLiteralText(heredoc.content);
      recordTaintedLiteral(ctx, lit, 'var');
      continue;
    }

    inspectWordExpansions(ctx, redir.target);
    const evaluated = evaluateWord(redir.target);
    const single = getSingleStaticValue(evaluated);

    switch (redir.operator) {
      case '<<<': {
        // here-string 仅提供标准输入，不触碰文件路径，但需收集可能流向 `read` + 算术求值的字面 `$(...)`
        const lit = collectWordLiteralText(redir.target);
        recordTaintedLiteral(ctx, lit, 'var');
        break;
      }
      case '<':
        checkEvaluatedPath(ctx, evaluated, { allowDevNull: true });
        break;
      case '<&':
        if (!single || !/^(?:\d+|-|\d+-)$/.test(single)) {
          escalate(ctx, 'destructiveOrDynamic');
        }
        break;
      case '>&': {
        if (single && /^(?:\d+|-|\d+-)$/.test(single)) {
          break;
        }
        if (single === DEV_NULL) {
          break;
        }
        // Bash 中 `>&file` 等价于 `>file 2>&1`，属于文件写入重定向
        checkEvaluatedPath(ctx, evaluated, { allowDevNull: true });
        escalate(ctx, 'workspaceWrite');
        break;
      }
      case '>':
      case '>>':
      case '>|':
      case '<>':
      case '&>':
      case '&>>': {
        // 允许字面 `/dev/null` 静默丢弃重定向（如 `2>/dev/null`）保持 `readonly`
        if (single === DEV_NULL) {
          break;
        }
        checkEvaluatedPath(ctx, evaluated, { allowDevNull: true });
        // 即使写向 `/tmp`，`ShellVfsAdapter(readonly)` 也会拦截写操作，故统一归为 `workspaceWrite`
        escalate(ctx, 'workspaceWrite');
        break;
      }
      case '<<':
      case '<<-':
        break;
      default:
        assertNever(redir.operator);
    }
  }
}

// ─── sed / awk 内部写操作微扫描器 ───

/** 扫描静态 `sed` 脚本中的 `w`/`W` 写文件命令、`r`/`R` 读文件命令与 GNU `e` 执行命令。 */
function inspectSedScript(ctx: ClassifierContext, script: string): void {
  let i = 0;
  const len = script.length;

  /**
   * 跳过由 `delim` 界定的 `sed` 模式或替换串。
   * 当 `isRegex === true` 时正确跟踪方括号字符类 `[...]`（含首字符 `]`、`^]` 及 POSIX `[:...:]`），
   * 避免把 `[/]` 或 `[|]` 内的分隔符误判为模式结束；替换串与 `y///` 中 `[` 为普通字面量。
   */
  const skipDelimited = (delim: string, isRegex: boolean): boolean => {
    let inBracket = false;
    let bracketStart = -1;
    while (i < len) {
      const ch = script[i];
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (isRegex) {
        if (!inBracket && ch === '[') {
          inBracket = true;
          bracketStart = i;
          i += 1;
          continue;
        }
        if (inBracket) {
          // POSIX 字符类 `[:alpha:]` / `[=a=]` / `[.ch.]` 内的 `]` 不关闭外层方括号（限定合法类体，防止跨界误跳）
          if (
            ch === '['
            && i + 1 < len
            && (script[i + 1] === ':' || script[i + 1] === '=' || script[i + 1] === '.')
          ) {
            const marker = script[i + 1];
            const closeIdx = script.indexOf(`${marker}]`, i + 2);
            if (closeIdx !== -1) {
              const inner = script.slice(i + 2, closeIdx);
              const validClassBody = marker === ':'
                ? /^[a-z]+$/.test(inner)
                : inner.length > 0 && inner.length <= 16 && !inner.includes('\n') && !inner.includes('/');
              if (validClassBody) {
                i = closeIdx + 2;
                continue;
              }
            }
          }
          const isLiteralLeadingClose =
            i === bracketStart + 1
            || (i === bracketStart + 2 && script[bracketStart + 1] === '^');
          if (ch === ']' && !isLiteralLeadingClose) {
            inBracket = false;
          }
          i += 1;
          continue;
        }
      }
      if (ch === delim) {
        i += 1;
        return true;
      }
      i += 1;
    }
    return false;
  };

  const skipToNewline = (): void => {
    while (i < len && script[i] !== '\n') i += 1;
  };

  while (i < len) {
    // 跳过空白与分号
    while (i < len && (script[i] === ' ' || script[i] === '\t' || script[i] === ';' || script[i] === '\n' || script[i] === '\r')) {
      i += 1;
    }
    if (i >= len) break;

    if (script[i] === '#') {
      skipToNewline();
      continue;
    }

    // 跳过地址范围（数字、`$`、`/regex/`、`\%regex%`、`,`、`+`、`~`、`!`）
    while (i < len) {
      const ch = script[i];
      if (ch === ' ' || ch === '\t' || ch === ',' || ch === '!' || ch === '$' || ch === '+' || ch === '~' || (ch >= '0' && ch <= '9')) {
        i += 1;
        continue;
      }
      if (ch === '/') {
        i += 1;
        if (!skipDelimited('/', true)) {
          escalate(ctx, 'workspaceWrite');
          return;
        }
        continue;
      }
      if (ch === '\\' && i + 1 < len) {
        const delim = script[i + 1];
        i += 2;
        if (!skipDelimited(delim, true)) {
          escalate(ctx, 'workspaceWrite');
          return;
        }
        continue;
      }
      break;
    }
    if (i >= len) break;

    const cmd = script[i];
    if (cmd === '{' || cmd === '}') {
      i += 1;
      continue;
    }
    if (cmd === 's' && i + 1 < len) {
      const delim = script[i + 1];
      i += 2;
      if (!skipDelimited(delim, true) || !skipDelimited(delim, false)) {
        // 模式/替换串未闭合或扫描失步时保守升级
        escalate(ctx, 'workspaceWrite');
        return;
      }
      // 读取 s 替换标志，直到 `;` / `\n` / `}` / `#`（注释延续至行尾）
      while (i < len && script[i] !== ';' && script[i] !== '\n' && script[i] !== '}') {
        const flag = script[i];
        if (flag === '#') {
          skipToNewline();
          break;
        }
        if (flag === 'w' || flag === 'W') {
          i += 1;
          while (i < len && (script[i] === ' ' || script[i] === '\t')) i += 1;
          const start = i;
          while (i < len && script[i] !== '\n' && script[i] !== ';' && script[i] !== '}') i += 1;
          const targetFile = script.slice(start, i).trim();
          if (targetFile) checkStaticPathBoundary(ctx, targetFile, { allowDevNull: true });
          escalate(ctx, 'workspaceWrite');
          break;
        }
        if (flag === 'e') {
          escalate(ctx, 'destructiveOrDynamic');
        }
        i += 1;
      }
      continue;
    }
    if (cmd === 'y' && i + 1 < len) {
      const delim = script[i + 1];
      i += 2;
      if (!skipDelimited(delim, false) || !skipDelimited(delim, false)) {
        escalate(ctx, 'workspaceWrite');
        return;
      }
      continue;
    }
    if (cmd === 'w' || cmd === 'W') {
      i += 1;
      while (i < len && (script[i] === ' ' || script[i] === '\t')) i += 1;
      const start = i;
      while (i < len && script[i] !== '\n' && script[i] !== ';' && script[i] !== '}') i += 1;
      const targetFile = script.slice(start, i).trim();
      if (targetFile) checkStaticPathBoundary(ctx, targetFile, { allowDevNull: true });
      escalate(ctx, 'workspaceWrite');
      continue;
    }
    if (cmd === 'r' || cmd === 'R') {
      i += 1;
      while (i < len && (script[i] === ' ' || script[i] === '\t')) i += 1;
      const start = i;
      while (i < len && script[i] !== '\n' && script[i] !== ';' && script[i] !== '}') i += 1;
      const targetFile = script.slice(start, i).trim();
      if (targetFile) checkStaticPathBoundary(ctx, targetFile, { allowDevNull: true });
      continue;
    }
    if (cmd === 'e') {
      escalate(ctx, 'destructiveOrDynamic');
      skipToNewline();
      continue;
    }
    if (cmd === 'a' || cmd === 'i' || cmd === 'c') {
      // 跳过追加/插入文本块：仅行尾连续奇数个反斜杠才触发续行，偶数个（如 `\\`）在换行处结束文本块
      i += 1;
      while (i < len) {
        if (script[i] === '\n') {
          let slashCount = 0;
          let k = i - 1;
          while (k >= 0 && script[k] === '\\') {
            slashCount += 1;
            k -= 1;
          }
          i += 1;
          if (slashCount % 2 === 0) break;
          continue;
        }
        i += 1;
      }
      continue;
    }
    if (cmd === ':' || cmd === 'b' || cmd === 't' || cmd === 'T') {
      i += 1;
      while (i < len && script[i] !== '\n' && script[i] !== ';' && script[i] !== '}') i += 1;
      continue;
    }
    i += 1;
  }
}

type AwkToken =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'op'; value: string }
  | { kind: 'newline' };

/** 轻量 AWK 词法器：跳过注释、字符串与正则字面量，正确处理后缀 `++`/`--` 除法与未闭合报错，避免误判或漏检。 */
function tokenizeAwkProgram(program: string): { tokens: AwkToken[]; unterminated: boolean } {
  const tokens: AwkToken[] = [];
  let i = 0;
  const len = program.length;
  let prevKind: 'none' | 'value' | 'other' = 'none';

  while (i < len) {
    const ch = program[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '\\' && program[i + 1] === '\n') {
      i += 2;
      continue;
    }
    if (ch === '\n') {
      tokens.push({ kind: 'newline' });
      prevKind = 'other';
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < len && program[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      let val = '';
      let closed = false;
      while (i < len) {
        if (program[i] === '"') {
          i += 1;
          closed = true;
          break;
        }
        if (program[i] === '\\' && i + 1 < len) {
          val += program[i + 1];
          i += 2;
        } else {
          val += program[i];
          i += 1;
        }
      }
      if (!closed) {
        return { tokens, unterminated: true };
      }
      tokens.push({ kind: 'string', value: val });
      prevKind = 'value';
      continue;
    }
    if (ch === '/' && prevKind !== 'value') {
      // 正则字面量 `/.../`（跟踪 `[...]` 首字符 `]` / `^]`，未闭合则报失步）
      i += 1;
      let inClass = false;
      let classStart = -1;
      let closed = false;
      while (i < len) {
        const c = program[i];
        if (c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (!inClass && c === '[') {
          inClass = true;
          classStart = i;
          i += 1;
          continue;
        }
        if (inClass) {
          const isLiteralLeadingClose =
            i === classStart + 1
            || (i === classStart + 2 && program[classStart + 1] === '^');
          if (c === ']' && !isLiteralLeadingClose) {
            inClass = false;
          }
          i += 1;
          continue;
        }
        if (c === '/') {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return { tokens, unterminated: true };
      }
      prevKind = 'value';
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_]/.test(program[i])) i += 1;
      const ident = program.slice(start, i);
      tokens.push({ kind: 'ident', value: ident });
      prevKind = (ident === 'print' || ident === 'printf' || ident === 'return' || ident === 'in')
        ? 'other'
        : 'value';
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < len && /[0-9.eE]/.test(program[i])) i += 1;
      prevKind = 'value';
      continue;
    }
    // 两字符运算符优先匹配：后缀 `++`/`--` 保持 `prevKind = 'value'`，防止 `x++ / 2 > "file"` 把 `/` 误当正则吞掉重定向
    const two = program.slice(i, i + 2);
    if (two === '++' || two === '--') {
      tokens.push({ kind: 'op', value: two });
      prevKind = prevKind === 'value' ? 'value' : 'other';
      i += 2;
      continue;
    }
    if (two === '>>' || two === '>=' || two === '<=' || two === '==' || two === '!=' || two === '||' || two === '&&' || two === '|&' || two === '!~') {
      tokens.push({ kind: 'op', value: two });
      prevKind = 'other';
      i += 2;
      continue;
    }
    tokens.push({ kind: 'op', value: ch });
    prevKind = (ch === ')' || ch === ']') ? 'value' : 'other';
    i += 1;
  }
  return { tokens, unterminated: false };
}

/** 从 AWK 重定向/输入目标位置提取静态字符串路径（支持括号包裹与相邻字符串拼接，如 `("/home/user/.cebian/...")`）。 */
function extractAwkTargetPath(tokens: readonly AwkToken[], startIdx: number): string | undefined {
  let idx = startIdx;
  let openParens = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok.kind === 'op' && tok.value === '(') {
      openParens += 1;
      idx += 1;
      continue;
    }
    break;
  }
  let joined = '';
  let sawString = false;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok.kind === 'string') {
      joined += tok.value;
      sawString = true;
      idx += 1;
      continue;
    }
    if (tok.kind === 'op' && tok.value === ')' && openParens > 0) {
      openParens -= 1;
      idx += 1;
      continue;
    }
    break;
  }
  return sawString ? joined : undefined;
}

/** 跳过 AWK `getline` 后的可选左值目标（`var`、`arr[...]`、`$1`、`$x`、`$(expr)`、`$$1`、`$++i`、`$i++`、`$+1`）。 */
function skipAwkLvalue(tokens: readonly AwkToken[], startIdx: number): number {
  let look = startIdx;
  let sawDollar = false;
  while (look < tokens.length) {
    const t = tokens[look];
    if (t.kind === 'op' && t.value === '$') {
      sawDollar = true;
      look += 1;
      continue;
    }
    break;
  }
  if (sawDollar) {
    while (look < tokens.length) {
      const t = tokens[look];
      if (t.kind === 'op' && (t.value === '++' || t.value === '--' || t.value === '+' || t.value === '-')) {
        look += 1;
        continue;
      }
      break;
    }
  }
  const afterPrefix = tokens[look];
  if (sawDollar && afterPrefix?.kind === 'op' && afterPrefix.value === '(') {
    let depth = 0;
    while (look < tokens.length) {
      const t = tokens[look];
      if (t.kind === 'op' && t.value === '(') depth += 1;
      else if (t.kind === 'op' && t.value === ')') {
        depth -= 1;
        look += 1;
        if (depth === 0) break;
        continue;
      }
      look += 1;
    }
    return look;
  }
  if (afterPrefix?.kind === 'ident') {
    look += 1;
    const afterIdent = tokens[look];
    if (afterIdent?.kind === 'op' && afterIdent.value === '[') {
      let depth = 0;
      while (look < tokens.length) {
        const t = tokens[look];
        if (t.kind === 'op' && t.value === '[') depth += 1;
        else if (t.kind === 'op' && t.value === ']') {
          depth -= 1;
          look += 1;
          if (depth === 0) break;
          continue;
        }
        look += 1;
      }
    }
    const afterSub = tokens[look];
    if (sawDollar && afterSub?.kind === 'op' && (afterSub.value === '++' || afterSub.value === '--')) {
      look += 1;
    }
  }
  return look;
}

/** 检查静态 AWK 程序内的输出重定向（`>` / `>>`）、管道输出（`|` / `|&`）、`system()` 与 `getline <`。 */
function inspectAwkProgram(ctx: ClassifierContext, program: string): void {
  const { tokens, unterminated } = tokenizeAwkProgram(program);
  if (unterminated) {
    escalate(ctx, 'destructiveOrDynamic');
  }
  let parenDepth = 0;
  let inPrint = false;
  let printBaseDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const next = tokens[i + 1];

    if (tok.kind === 'newline') {
      if (inPrint && parenDepth <= printBaseDepth) {
        inPrint = false;
      }
      continue;
    }

    if (tok.kind === 'ident') {
      if (tok.value === 'system' && next?.kind === 'op' && next.value === '(') {
        escalate(ctx, 'destructiveOrDynamic');
      } else if (tok.value === 'print' || tok.value === 'printf') {
        inPrint = true;
        printBaseDepth = parenDepth;
      } else if (tok.value === 'getline') {
        const prev = tokens[i - 1];
        if (prev?.kind === 'op' && (prev.value === '|' || prev.value === '|&')) {
          escalate(ctx, 'destructiveOrDynamic');
        }
        // `getline [lvalue] < "file"` 或 `getline [lvalue] < ("file")`（支持 `arr[...]`、`$1`、`$(...)` 左值）
        const look = skipAwkLvalue(tokens, i + 1);
        const lookTok = tokens[look];
        if (lookTok?.kind === 'op' && lookTok.value === '<') {
          const targetPath = extractAwkTargetPath(tokens, look + 1);
          if (targetPath !== undefined) {
            checkStaticPathBoundary(ctx, targetPath, { allowDevNull: true });
          }
        }
      }
      continue;
    }

    if (tok.kind === 'op') {
      if (tok.value === '(') {
        parenDepth += 1;
        continue;
      }
      if (tok.value === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
        continue;
      }
      if (tok.value === ';' || tok.value === '}') {
        if (inPrint && parenDepth <= printBaseDepth) {
          inPrint = false;
        }
        continue;
      }
      if (tok.value === '>>') {
        const targetPath = extractAwkTargetPath(tokens, i + 1);
        if (targetPath !== undefined) {
          checkStaticPathBoundary(ctx, targetPath, { allowDevNull: true });
        }
        escalate(ctx, 'workspaceWrite');
        continue;
      }
      if (inPrint && parenDepth === printBaseDepth) {
        if (tok.value === '>') {
          const targetPath = extractAwkTargetPath(tokens, i + 1);
          if (targetPath !== undefined) {
            checkStaticPathBoundary(ctx, targetPath, { allowDevNull: true });
          }
          // 即使 awk 重定向到 `/dev/null`，底层仍调用 `writeFile('/dev/null')`，在 `readonly` 模式下会被拦截
          escalate(ctx, 'workspaceWrite');
          continue;
        }
        if (tok.value === '|' || tok.value === '|&') {
          escalate(ctx, 'destructiveOrDynamic');
          continue;
        }
      }
    }
  }
}

// ─── 单条命令分类逻辑 ───

function normalizeCommandName(rawName: string): { canonical: string; hasExplicitPath: boolean } {
  if (!rawName.includes('/')) {
    return { canonical: rawName, hasExplicitPath: false };
  }
  const binMatch = /^\/(?:usr\/)?bin\/([^/]+)$/.exec(rawName);
  if (binMatch) {
    return { canonical: binMatch[1], hasExplicitPath: false };
  }
  return { canonical: rawName, hasExplicitPath: true };
}

function classifyWrappedCommand(
  ctx: ClassifierContext,
  subNameWord: WordNode | undefined,
  subArgs: readonly WordNode[],
  options: { bypassFunctions?: boolean } = {},
): void {
  if (!subNameWord) return;
  classifySimpleCommandParts(ctx, subNameWord, subArgs, options);
}

function classifySedCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let hasExplicitScript = false;
  let expectScript = false;
  let expectFile = false;
  let afterDoubleDash = false;
  let positionalIndex = 0;

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);

    if (expectScript) {
      expectScript = false;
      if (single !== undefined) {
        inspectSedScript(ctx, single);
      } else {
        escalate(ctx, 'workspaceWrite');
      }
      continue;
    }
    if (expectFile) {
      expectFile = false;
      checkEvaluatedPath(ctx, ev, { allowDevNull: true });
      // `-f script.sed` 无法静态检查脚本文件内是否含 `w` / `e` 命令
      escalate(ctx, 'workspaceWrite');
      continue;
    }

    if (!afterDoubleDash && ev.kind === 'dynamic') {
      if ((!hasExplicitScript && positionalIndex === 0) || ev.staticPrefix.startsWith('-')) {
        // 动态参数可能是 `-i` 或含 `w` 命令的 sed 脚本
        escalate(ctx, 'workspaceWrite');
        if (!hasExplicitScript && positionalIndex === 0) positionalIndex += 1;
      } else {
        checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
      }
      continue;
    }

    if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (single === '--in-place' || single.startsWith('--in-place=')) {
        escalate(ctx, 'workspaceWrite');
        continue;
      }
      if (single === '-e' || single === '--expression') {
        hasExplicitScript = true;
        expectScript = true;
        continue;
      }
      if (single.startsWith('--expression=')) {
        hasExplicitScript = true;
        inspectSedScript(ctx, single.slice('--expression='.length));
        continue;
      }
      if (single === '-f' || single === '--file') {
        hasExplicitScript = true;
        expectFile = true;
        continue;
      }
      if (single.startsWith('--file=')) {
        hasExplicitScript = true;
        checkStaticPathBoundary(ctx, single.slice('--file='.length), {
          allowDevNull: true,
          isTildeExpansion: ev.hasTildeAfterEquals,
        });
        escalate(ctx, 'workspaceWrite');
        continue;
      }
      if (!single.startsWith('--')) {
        // 扫描短选项组合（如 `-i`、`-i.bak`、`-ni`、`-Ei`、`-e...`、`-f...`）
        for (let idx = 1; idx < single.length; idx++) {
          const flag = single[idx];
          if (flag === 'i') {
            escalate(ctx, 'workspaceWrite');
            break;
          }
          if (flag === 'e') {
            hasExplicitScript = true;
            const inlineScript = single.slice(idx + 1);
            if (inlineScript) inspectSedScript(ctx, inlineScript);
            else expectScript = true;
            break;
          }
          if (flag === 'f') {
            hasExplicitScript = true;
            const inlineFile = single.slice(idx + 1);
            if (inlineFile) {
              checkStaticPathBoundary(ctx, inlineFile, { allowDevNull: true });
              escalate(ctx, 'workspaceWrite');
            } else {
              expectFile = true;
            }
            break;
          }
        }
      }
      continue;
    }

    if (!hasExplicitScript && positionalIndex === 0) {
      positionalIndex += 1;
      if (single !== undefined) {
        inspectSedScript(ctx, single);
      } else {
        escalate(ctx, 'workspaceWrite');
      }
      continue;
    }
    positionalIndex += 1;
    checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
  }
}

function classifyAwkCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let hasProgramFile = false;
  let expectFile = false;
  let expectValue = false;
  let expectInclude = false;
  let afterDoubleDash = false;
  let sawProgram = false;

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);

    if (expectFile) {
      expectFile = false;
      checkEvaluatedPath(ctx, ev, { allowDevNull: true });
      // 无法静态证明外部 awk 脚本文件不包含写重定向或系统调用
      escalate(ctx, 'destructiveOrDynamic');
      continue;
    }
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (expectInclude) {
      expectInclude = false;
      if (single === 'inplace' || ev.kind === 'dynamic') {
        escalate(ctx, 'workspaceWrite');
      }
      continue;
    }

    if (!afterDoubleDash && !sawProgram && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (single === '-f' || single === '--file') {
        hasProgramFile = true;
        expectFile = true;
        continue;
      }
      if (single.startsWith('--file=')) {
        hasProgramFile = true;
        checkStaticPathBoundary(ctx, single.slice('--file='.length), {
          allowDevNull: true,
          isTildeExpansion: ev.hasTildeAfterEquals,
        });
        escalate(ctx, 'destructiveOrDynamic');
        continue;
      }
      if (single.startsWith('-f') && single.length > 2) {
        hasProgramFile = true;
        checkStaticPathBoundary(ctx, single.slice(2), { allowDevNull: true });
        escalate(ctx, 'destructiveOrDynamic');
        continue;
      }
      if (single === '-F' || single === '-v' || single === '--field-separator' || single === '--assign') {
        expectValue = true;
        continue;
      }
      if (single === '-i' || single === '--include') {
        expectInclude = true;
        continue;
      }
      if (single === '--include=inplace' || single.startsWith('-iinplace')) {
        escalate(ctx, 'workspaceWrite');
        continue;
      }
      continue;
    }

    if (!hasProgramFile && !sawProgram) {
      sawProgram = true;
      if (single !== undefined) {
        inspectAwkProgram(ctx, single);
      } else {
        // 动态 awk 程序字符串可能拼接出 `> "file"` 或 `system(...)`
        escalate(ctx, 'destructiveOrDynamic');
      }
      continue;
    }

    // 尾部参数：跳过 `VAR=value` 变量赋值，其余按文件路径校验边界
    if (single !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(single)) {
      continue;
    }
    checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
  }
}

function classifySortCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let expectOutputFile = false;
  let expectPathValue = false;
  let expectOtherValue = false;
  let afterDoubleDash = false;

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);

    if (expectOutputFile) {
      expectOutputFile = false;
      checkEvaluatedPath(ctx, ev, { allowDevNull: true });
      escalate(ctx, 'workspaceWrite');
      continue;
    }
    if (expectPathValue) {
      expectPathValue = false;
      checkEvaluatedPath(ctx, ev, { allowDevNull: true });
      continue;
    }
    if (expectOtherValue) {
      expectOtherValue = false;
      continue;
    }

    if (!afterDoubleDash && ev.kind === 'dynamic') {
      if (ev.staticPrefix.startsWith('-')) {
        escalate(ctx, 'workspaceWrite');
      } else {
        checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
      }
      continue;
    }

    if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (single === '--output') {
        expectOutputFile = true;
        continue;
      }
      if (single.startsWith('--output=')) {
        checkStaticPathBoundary(ctx, single.slice('--output='.length), {
          allowDevNull: true,
          isTildeExpansion: ev.hasTildeAfterEquals,
        });
        escalate(ctx, 'workspaceWrite');
        continue;
      }
      if (single === '--compress-program' || single.startsWith('--compress-program=')) {
        escalate(ctx, 'destructiveOrDynamic');
        if (single === '--compress-program') expectOtherValue = true;
        continue;
      }
      if (single === '--temporary-directory' || single === '--files0-from') {
        expectPathValue = true;
        continue;
      }
      if (single.startsWith('--temporary-directory=')) {
        checkStaticPathBoundary(ctx, single.slice('--temporary-directory='.length), {
          isTildeExpansion: ev.hasTildeAfterEquals,
        });
        continue;
      }
      if (single.startsWith('--files0-from=')) {
        checkStaticPathBoundary(ctx, single.slice('--files0-from='.length), {
          allowDevNull: true,
          allowDash: true,
          isTildeExpansion: ev.hasTildeAfterEquals,
        });
        continue;
      }
      if (SORT_VALUE_FLAGS.has(single)) {
        if (single === '-T') expectPathValue = true;
        else expectOtherValue = true;
        continue;
      }
      if (!single.startsWith('--')) {
        // 正确解析组合短选项，防止 `-to`（分隔符为 `o`）误判为 `-o`
        for (let idx = 1; idx < single.length; idx++) {
          const flag = single[idx];
          if (flag === 'o') {
            const inlineOut = single.slice(idx + 1);
            if (inlineOut) {
              checkStaticPathBoundary(ctx, inlineOut, { allowDevNull: true });
              escalate(ctx, 'workspaceWrite');
            } else {
              expectOutputFile = true;
            }
            break;
          }
          if (flag === 't' || flag === 'k' || flag === 'S') {
            if (idx === single.length - 1) expectOtherValue = true;
            break;
          }
          if (flag === 'T') {
            const inlineDir = single.slice(idx + 1);
            if (inlineDir) checkStaticPathBoundary(ctx, inlineDir);
            else expectPathValue = true;
            break;
          }
        }
      }
      continue;
    }

    checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
  }
}

function classifyGzipCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let stdoutOrInspectOnly = false;
  let hasFileOperand = false;
  let expectSuffix = false;
  let afterDoubleDash = false;

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);

    if (expectSuffix) {
      expectSuffix = false;
      continue;
    }

    if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (
        single === '--stdout'
        || single === '--to-stdout'
        || single === '--test'
        || single === '--list'
        || single === '--help'
        || single === '--version'
      ) {
        stdoutOrInspectOnly = true;
        continue;
      }
      if (single === '-S' || single === '--suffix') {
        expectSuffix = true;
        continue;
      }
      if (!single.startsWith('--')) {
        for (let idx = 1; idx < single.length; idx++) {
          const flag = single[idx];
          if (flag === 'c' || flag === 't' || flag === 'l' || flag === 'h' || flag === 'V') {
            stdoutOrInspectOnly = true;
          } else if (flag === 'S') {
            if (idx === single.length - 1) expectSuffix = true;
            break;
          }
        }
      }
      continue;
    }

    if (single !== '-') {
      hasFileOperand = true;
    }
    checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
  }

  // `gzip`/`gunzip` 带文件操作数且未指定 `-c`/`-t`/`-l` 时会原地改写/生成压缩文件
  if (hasFileOperand && !stdoutOrInspectOnly) {
    escalate(ctx, 'workspaceWrite');
  }
}

function classifyFindCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let inExpression = false;
  let expectSafeValue = false;
  let expectPathValue = false;
  let expectWriteFile = false;

  for (let i = 0; i < args.length; i++) {
    const argWord = args[i];
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);

    if (expectWriteFile) {
      expectWriteFile = false;
      checkEvaluatedPath(ctx, ev, { allowDevNull: true });
      escalate(ctx, 'workspaceWrite');
      continue;
    }
    if (expectPathValue) {
      expectPathValue = false;
      checkEvaluatedPath(ctx, ev, { allowDevNull: true });
      continue;
    }
    if (expectSafeValue) {
      expectSafeValue = false;
      continue;
    }

    if (single === '-delete') {
      inExpression = true;
      escalate(ctx, 'destructiveOrDynamic');
      continue;
    }
    if (single === '-exec' || single === '-execdir' || single === '-ok' || single === '-okdir') {
      inExpression = true;
      escalate(ctx, 'destructiveOrDynamic');
      // 顺带静态检查 `-exec ... ;/+` 内部的真实子命令，使 `find . -exec rm -rf / \;` 直接升至 `blocked`
      const subCmdWords: WordNode[] = [];
      let j = i + 1;
      while (j < args.length) {
        const tok = getSingleStaticValue(evaluateWord(args[j]));
        if (tok === ';' || tok === '+') break;
        subCmdWords.push(args[j]);
        j += 1;
      }
      if (subCmdWords.length > 0) {
        classifyWrappedCommand(ctx, subCmdWords[0], subCmdWords.slice(1));
      }
      i = j;
      continue;
    }
    if (single === '-fls' || single === '-fprint' || single === '-fprint0' || single === '-fprintf') {
      inExpression = true;
      expectWriteFile = true;
      continue;
    }

    if (single !== undefined && (single.startsWith('-') || single === '!' || single === '(' || single === ')')) {
      inExpression = true;
      if (FIND_PATH_VALUE_PREDICATES.has(single)) {
        expectPathValue = true;
      } else if (FIND_SAFE_VALUE_PREDICATES.has(single)) {
        expectSafeValue = true;
      }
      continue;
    }

    if (!inExpression) {
      // 表达式开始前的参数均为检索起始路径
      checkEvaluatedPath(ctx, ev);
    } else if (ev.kind === 'dynamic' && (ev.staticPrefix === '' || ev.staticPrefix.startsWith('-'))) {
      // 表达式位置出现未知动态词，可能展开为 `-delete` / `-exec`
      escalate(ctx, 'destructiveOrDynamic');
    }
  }
}

function classifyGrepCommand(ctx: ClassifierContext, canonical: string, args: readonly WordNode[]): void {
  let hasExplicitPattern = false;
  let expectPattern = false;
  let expectFile = false;
  let expectValue = false;
  let afterDoubleDash = false;
  let sawPositionalPattern = false;

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);

    if (expectPattern) {
      expectPattern = false;
      continue;
    }
    if (expectFile) {
      expectFile = false;
      checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
      continue;
    }
    if (expectValue) {
      expectValue = false;
      continue;
    }

    if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (single === '--pre' || single.startsWith('--pre=')) {
        escalate(ctx, 'destructiveOrDynamic');
        if (single === '--pre') expectValue = true;
        continue;
      }
      if (single === '-e' || single === '--regexp') {
        hasExplicitPattern = true;
        expectPattern = true;
        continue;
      }
      if (single.startsWith('--regexp=')) {
        hasExplicitPattern = true;
        continue;
      }
      if (canonical === 'rg' && (single === '--files' || single === '--type-list')) {
        // `rg --files [PATHS...]` 不接受模式位置参数，后续位置参数均为路径
        hasExplicitPattern = true;
        continue;
      }
      if (single === '-f' || single === '--file' || single === '--ignore-file' || single === '--exclude-from') {
        if (single !== '--ignore-file' && single !== '--exclude-from') hasExplicitPattern = true;
        expectFile = true;
        continue;
      }
      if (single.startsWith('--file=')) {
        hasExplicitPattern = true;
        checkStaticPathBoundary(ctx, single.slice('--file='.length), {
          allowDevNull: true,
          allowDash: true,
          isTildeExpansion: ev.hasTildeAfterEquals,
        });
        continue;
      }
      if (single.startsWith('--ignore-file=') || single.startsWith('--exclude-from=')) {
        const eqIdx = single.indexOf('=');
        checkStaticPathBoundary(ctx, single.slice(eqIdx + 1), {
          allowDevNull: true,
          isTildeExpansion: ev.hasTildeAfterEquals,
        });
        continue;
      }
      if (GREP_VALUE_FLAGS.has(single) || (canonical === 'rg' && (single === '-E' || single === '-r'))) {
        expectValue = true;
        continue;
      }
      if (!single.startsWith('--')) {
        for (let idx = 1; idx < single.length; idx++) {
          const flag = single[idx];
          if (flag === 'e') {
            hasExplicitPattern = true;
            if (idx === single.length - 1) expectPattern = true;
            break;
          }
          if (flag === 'f') {
            hasExplicitPattern = true;
            const inlineFile = single.slice(idx + 1);
            if (inlineFile) checkStaticPathBoundary(ctx, inlineFile, { allowDevNull: true, allowDash: true });
            else expectFile = true;
            break;
          }
          if (
            flag === 'm'
            || flag === 'A'
            || flag === 'B'
            || flag === 'C'
            || flag === 'g'
            || flag === 't'
            || flag === 'T'
            || (canonical === 'rg' && (flag === 'r' || flag === 'E'))
          ) {
            if (idx === single.length - 1) expectValue = true;
            break;
          }
        }
      }
      continue;
    }

    if (!hasExplicitPattern && !sawPositionalPattern) {
      sawPositionalPattern = true;
      continue;
    }
    checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
  }
}

function classifyJqCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let hasFilterFile = false;
  let expectFile = false;
  let expectDir = false;
  let expectTwoValues = 0;
  let expectVarThenFile = false;
  let expectOneValue = false;
  let positionalAsValues = false;
  let afterDoubleDash = false;
  let sawFilter = false;

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);

    if (expectFile) {
      expectFile = false;
      checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
      continue;
    }
    if (expectDir) {
      expectDir = false;
      checkEvaluatedPath(ctx, ev);
      continue;
    }
    if (expectVarThenFile) {
      expectVarThenFile = false;
      expectFile = true;
      continue;
    }
    if (expectTwoValues > 0) {
      expectTwoValues -= 1;
      continue;
    }
    if (expectOneValue) {
      expectOneValue = false;
      continue;
    }

    if (!afterDoubleDash && ev.kind === 'dynamic' && ev.staticPrefix.startsWith('-L')) {
      checkDynamicPathHint(ctx, {
        kind: 'dynamic',
        staticPrefix: ev.staticPrefix.slice(2),
        staticSegments: ev.staticSegments,
      });
      continue;
    }

    if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (single === '--args' || single === '--jsonargs') {
        positionalAsValues = true;
        continue;
      }
      if (single === '-f' || single === '--from-file') {
        hasFilterFile = true;
        expectFile = true;
        continue;
      }
      if (single.startsWith('--from-file=')) {
        hasFilterFile = true;
        checkStaticPathBoundary(ctx, single.slice('--from-file='.length), {
          allowDevNull: true,
          allowDash: true,
          isTildeExpansion: ev.hasTildeAfterEquals,
        });
        continue;
      }
      if (single.startsWith('-f') && single.length > 2) {
        hasFilterFile = true;
        checkStaticPathBoundary(ctx, single.slice(2), { allowDevNull: true, allowDash: true });
        continue;
      }
      if (single === '-L') {
        expectDir = true;
        continue;
      }
      if (single.startsWith('-L') && single.length > 2) {
        checkStaticPathBoundary(ctx, single.slice(2));
        continue;
      }
      if (single === '--rawfile' || single === '--slurpfile') {
        expectVarThenFile = true;
        continue;
      }
      if (single === '--arg' || single === '--argjson') {
        expectTwoValues = 2;
        continue;
      }
      if (single === '--indent') {
        expectOneValue = true;
        continue;
      }
      if (!single.startsWith('--')) {
        for (let idx = 1; idx < single.length; idx++) {
          const flag = single[idx];
          if (flag === 'f') {
            hasFilterFile = true;
            const inlineFile = single.slice(idx + 1);
            if (inlineFile) checkStaticPathBoundary(ctx, inlineFile, { allowDevNull: true, allowDash: true });
            else expectFile = true;
            break;
          }
          if (flag === 'L') {
            const inlineDir = single.slice(idx + 1);
            if (inlineDir) checkStaticPathBoundary(ctx, inlineDir);
            else expectDir = true;
            break;
          }
        }
      }
      continue;
    }

    if (!hasFilterFile && !sawFilter) {
      sawFilter = true;
      continue;
    }
    if (!positionalAsValues) {
      checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
    }
  }
}

function classifyDdCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);
    if (single === undefined) {
      checkEvaluatedPath(ctx, ev, { allowDevNull: true });
      escalate(ctx, 'workspaceWrite');
      continue;
    }
    if (single.startsWith('of=')) {
      checkStaticPathBoundary(ctx, single.slice(3), {
        allowDevNull: true,
        isTildeExpansion: ev.hasTildeAfterEquals,
      });
      escalate(ctx, 'workspaceWrite');
      continue;
    }
    if (single.startsWith('if=')) {
      checkStaticPathBoundary(ctx, single.slice(3), {
        allowDevNull: true,
        isTildeExpansion: ev.hasTildeAfterEquals,
      });
    }
  }
}

function classifyMktempCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let expectTmpdir = false;
  let dryRunOnly = false;
  let afterDoubleDash = false;

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);

    if (expectTmpdir) {
      expectTmpdir = false;
      checkEvaluatedPath(ctx, ev);
      continue;
    }
    if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (single === '-p' || single === '--tmpdir') {
        expectTmpdir = true;
        continue;
      }
      if (single.startsWith('--tmpdir=')) {
        const dir = single.slice('--tmpdir='.length);
        if (dir) checkStaticPathBoundary(ctx, dir, { isTildeExpansion: ev.hasTildeAfterEquals });
        continue;
      }
      if (single === '-u' || single === '--dry-run') {
        dryRunOnly = true;
        continue;
      }
      if (!single.startsWith('--')) {
        // 扫描短选项组合与内联目录（如 `-du`、`-uq`、`-p/path`、`-dp /path`）
        for (let idx = 1; idx < single.length; idx++) {
          const flag = single[idx];
          if (flag === 'u') {
            dryRunOnly = true;
          } else if (flag === 'p') {
            const inlineDir = single.slice(idx + 1);
            if (inlineDir) checkStaticPathBoundary(ctx, inlineDir);
            else expectTmpdir = true;
            break;
          }
        }
      }
      continue;
    }
    checkEvaluatedPath(ctx, ev);
  }

  // `mktemp` 创建文件/目录（即使位于 `/tmp`，`readonly` 模式下适配器也会拒绝写入）
  if (!dryRunOnly) {
    escalate(ctx, 'workspaceWrite');
  }
}

function classifyCdCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let targetWord: WordNode | undefined;
  let afterDoubleDash = false;

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);
    if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') afterDoubleDash = true;
      continue;
    }
    targetWord = argWord;
    break;
  }

  if (!targetWord) {
    // 无参 `cd` 回到 `$HOME`；若 `HOME` 已被改写/清除则保守升级并重置根深度
    if (ctx.homeReassigned) {
      escalate(ctx, 'destructiveOrDynamic');
    }
    ctx.currentCwd = ctx.workspaceRoot;
    return;
  }

  const ev = evaluateWord(targetWord);
  const single = getSingleStaticValue(ev);
  if (single === '-') {
    ctx.currentCwd = ctx.workspaceRoot;
    return;
  }

  const kind = checkEvaluatedPath(ctx, ev);
  if (kind === 'blocked') return;

  if (single !== undefined) {
    if (single === '~' || single.startsWith('~/')) {
      if (ctx.homeReassigned) {
        ctx.currentCwd = ctx.workspaceRoot;
      } else {
        const rel = single === '~' ? '' : single.slice(1).replace(/^\/+/, '');
        ctx.currentCwd = rel ? normalizePath(`${ctx.workspaceRoot}/${rel}`) : ctx.workspaceRoot;
      }
    } else if (single.startsWith('/')) {
      ctx.currentCwd = normalizePath(single);
    } else if (
      ctx.cdpathAssigned
      && !single.startsWith('./')
      && !single.startsWith('../')
      && single !== '.'
      && single !== '..'
    ) {
      // `CDPATH` 已配置时相对 `cd` 可能跳入其他基准目录，保守升级并重置根深度
      escalate(ctx, 'destructiveOrDynamic');
      ctx.currentCwd = ctx.workspaceRoot;
    } else {
      ctx.currentCwd = normalizePath(`${ctx.currentCwd}/${single}`);
    }
  } else {
    // 动态 `cd` 后按最保守的根深度（0）继续检查后续相对路径 `..`
    ctx.currentCwd = ctx.workspaceRoot;
  }
}

function classifyUniqCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let positionalCount = 0;
  let expectValue = false;
  let afterDoubleDash = false;

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (single === '-f' || single === '-s' || single === '-w' || single === '--skip-fields' || single === '--skip-chars' || single === '--check-chars') {
        expectValue = true;
      }
      continue;
    }
    positionalCount += 1;
    checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
    // `uniq [OPTIONS] INPUT OUTPUT` 第 2 个非 `-` 位置参数会写入输出文件
    if (positionalCount >= 2 && single !== '-') {
      escalate(ctx, 'workspaceWrite');
    }
  }
}

function classifyTestCommand(
  ctx: ClassifierContext,
  canonical: string,
  args: readonly WordNode[],
): void {
  const effectiveArgs = canonical === '['
    && args.length > 0
    && getSingleStaticValue(evaluateWord(args[args.length - 1])) === ']'
    ? args.slice(0, -1)
    : args;

  const isBinaryComparisonOp = (op: string | undefined): boolean =>
    op !== undefined && (FILE_TEST_BINARY_OPS.has(op) || TEST_NON_FILE_BINARY_OPS.has(op));

  const inspectDynamicTestOperand = (word: WordNode): void => {
    checkForWordPathHazard(ctx, evaluateWord(word));
    const lit = collectWordLiteralText(word);
    if (lit.includes('[') || containsCommandSubstSyntax(lit)) {
      inspectVarRefSubscript(ctx, word);
    }
  };

  const inspectSlice = (slice: readonly WordNode[]): void => {
    const len = slice.length;
    if (len <= 1) return;

    const evaluated = slice.map((w) => evaluateWord(w));
    const statics = evaluated.map((ev) => getSingleStaticValue(ev));

    if (len === 2) {
      const s0 = statics[0];
      if (s0 === '!') return;
      if (s0 !== undefined) {
        if (FILE_TEST_UNARY_OPS.has(s0)) {
          checkEvaluatedPath(ctx, evaluated[1], { allowDevNull: true });
        } else if (s0 === '-v' || s0 === '-R') {
          inspectVarRefSubscript(ctx, slice[1]);
        }
        return;
      }
      // 2 元 `test "$op" arg` 中动态首参可能是 `-f`/`-v` 等一元操作符
      inspectDynamicTestOperand(slice[1]);
      return;
    }

    if (len === 3) {
      const [s0, s1, s2] = statics;
      // POSIX 3 参数优先判定中置二元比较操作符（含 `[ -a = -a ]`、`[ -f -nt file ]`、`[ ! -nt file ]`）
      if (s1 !== undefined && FILE_TEST_BINARY_OPS.has(s1)) {
        checkEvaluatedPath(ctx, evaluated[0], { allowDevNull: true });
        checkEvaluatedPath(ctx, evaluated[2], { allowDevNull: true });
        return;
      }
      if (s1 !== undefined && TEST_NON_FILE_BINARY_OPS.has(s1)) {
        return;
      }
      if (s1 === undefined) {
        // 动态中置符可能是 `-nt`/`-ot`/`-ef` 或 `! "$op" arg`
        if (s0 !== '!') checkForWordPathHazard(ctx, evaluated[0]);
        inspectDynamicTestOperand(slice[2]);
        return;
      }
      if (s0 === '!') {
        inspectSlice(slice.slice(1));
        return;
      }
      if (s1 === '-a' || s1 === '-o') {
        return;
      }
      if (s0 === '(' && s2 === ')') {
        return;
      }
    }

    if (len === 4) {
      if (statics[0] === '!') {
        inspectSlice(slice.slice(1));
        return;
      }
      if (statics[0] === '(' && statics[3] === ')') {
        inspectSlice(slice.slice(1, 3));
        return;
      }
    }

    // 通用递归下降解析（对齐 `just-bash` 的 `parseOr`/`parseAnd`/`parseNot`/`parsePrimary` 优先级：
    // 二元比较操作符前瞻优先于一元操作符，中缀 `-a`/`-o` 仅连接子表达式，不作文件存在测试）
    const parseOr = (pos: number): number => {
      let cur = parseAnd(pos);
      while (cur < len && statics[cur] === '-o') {
        cur = parseAnd(cur + 1);
      }
      return cur;
    };

    const parseAnd = (pos: number): number => {
      let cur = parseNot(pos);
      while (cur < len && statics[cur] === '-a') {
        cur = parseNot(cur + 1);
      }
      return cur;
    };

    const parseNot = (pos: number): number => {
      let cur = pos;
      while (cur < len && statics[cur] === '!') {
        cur += 1;
      }
      return parsePrimary(cur);
    };

    const parsePrimary = (pos: number): number => {
      if (pos >= len) return pos;
      const s0 = statics[pos];
      const s1 = pos + 1 < len ? statics[pos + 1] : undefined;

      if (s0 === '(' && !(pos + 2 < len && isBinaryComparisonOp(s1))) {
        const end = parseOr(pos + 1);
        return end < len && statics[end] === ')' ? end + 1 : end;
      }

      if (pos + 2 < len) {
        if (s1 !== undefined && FILE_TEST_BINARY_OPS.has(s1)) {
          checkEvaluatedPath(ctx, evaluated[pos], { allowDevNull: true });
          checkEvaluatedPath(ctx, evaluated[pos + 2], { allowDevNull: true });
          return pos + 3;
        }
        if (s1 !== undefined && TEST_NON_FILE_BINARY_OPS.has(s1)) {
          return pos + 3;
        }
      }

      if (pos + 1 < len) {
        if (s0 !== undefined) {
          if (FILE_TEST_UNARY_OPS.has(s0)) {
            checkEvaluatedPath(ctx, evaluated[pos + 1], { allowDevNull: true });
            return pos + 2;
          }
          if (s0 === '-v' || s0 === '-R') {
            inspectVarRefSubscript(ctx, slice[pos + 1]);
            return pos + 2;
          }
          if (TEST_NON_FILE_UNARY_OPS.has(s0)) {
            return pos + 2;
          }
        }
      }

      if (pos + 2 < len && s1 === undefined && s0 !== '(' && s0 !== '!' && statics[pos + 2] !== '-a' && statics[pos + 2] !== '-o' && statics[pos + 2] !== ')') {
        // 动态中置符可能是 `-nt`/`-ot`/`-ef`（如 `[ "$a" "$op" ~/.cebian/memories/a -a -f logs.txt ]`）
        checkForWordPathHazard(ctx, evaluated[pos]);
        inspectDynamicTestOperand(slice[pos + 2]);
        return pos + 3;
      }

      if (pos + 1 < len && s0 === undefined && s1 !== '-a' && s1 !== '-o' && s1 !== ')') {
        inspectDynamicTestOperand(slice[pos + 1]);
        return pos + 2;
      }

      return pos + 1;
    };

    let pos = 0;
    while (pos < len) {
      const next = parseOr(pos);
      pos = next > pos ? next : pos + 1;
    }
  };

  inspectSlice(effectiveArgs);
}

function classifyReadonlyFileCommand(
  ctx: ClassifierContext,
  canonical: string,
  args: readonly WordNode[],
): void {
  let afterDoubleDash = false;
  let expectOutputFile = false;
  let expectValue = false;

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);

    if (expectOutputFile) {
      expectOutputFile = false;
      checkEvaluatedPath(ctx, ev, { allowDevNull: true });
      escalate(ctx, 'workspaceWrite');
      continue;
    }
    if (expectValue) {
      expectValue = false;
      continue;
    }

    if (
      !afterDoubleDash
      && ev.kind === 'dynamic'
      && (canonical === 'tree' || canonical === 'base64' || canonical === 'html-to-markdown')
      && ev.staticPrefix.startsWith('-')
    ) {
      // 动态 `-` 前缀选项可能展开为 `-o` / `--output=...` 写文件参数，保守升级并预检内联路径提示
      if (ev.staticPrefix.startsWith('--output=')) {
        checkDynamicPathHint(ctx, {
          kind: 'dynamic',
          staticPrefix: ev.staticPrefix.slice('--output='.length),
          staticSegments: ev.staticSegments,
          hasLeadingTildeExpansion: ev.hasTildeAfterEquals,
        });
      } else if (ev.staticPrefix.startsWith('-o') && ev.staticPrefix.length > 2) {
        checkDynamicPathHint(ctx, {
          kind: 'dynamic',
          staticPrefix: ev.staticPrefix.slice(2),
          staticSegments: ev.staticSegments,
        });
      } else {
        checkDynamicPathHint(ctx, ev);
      }
      escalate(ctx, 'workspaceWrite');
      continue;
    }

    if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') {
        afterDoubleDash = true;
        continue;
      }
      // `tree -o` / `base64 -o` / `html-to-markdown -o` 写文件选项（含 `-oFILE` 与短选项组合 `-ao FILE`）
      if (canonical === 'tree' || canonical === 'base64' || canonical === 'html-to-markdown') {
        if (single === '-o' || single === '--output') {
          expectOutputFile = true;
          continue;
        }
        if (single.startsWith('--output=')) {
          checkStaticPathBoundary(ctx, single.slice('--output='.length), {
            allowDevNull: true,
            isTildeExpansion: ev.hasTildeAfterEquals,
          });
          escalate(ctx, 'workspaceWrite');
          continue;
        }
        if (!single.startsWith('--')) {
          let handledFlag = false;
          for (let idx = 1; idx < single.length; idx++) {
            const flag = single[idx];
            if (
              (canonical === 'base64' && flag === 'w')
              || (canonical === 'html-to-markdown' && (flag === 'b' || flag === 'c' || flag === 'r'))
              || (canonical === 'tree' && (flag === 'L' || flag === 'I' || flag === 'P'))
            ) {
              if (idx === single.length - 1) expectValue = true;
              handledFlag = true;
              break;
            }
            if (flag === 'o') {
              const inlineOut = single.slice(idx + 1);
              if (inlineOut) {
                checkStaticPathBoundary(ctx, inlineOut, { allowDevNull: true });
                escalate(ctx, 'workspaceWrite');
              } else {
                expectOutputFile = true;
              }
              handledFlag = true;
              break;
            }
          }
          if (handledFlag) continue;
        }
      }
      // 校验常见只读命令中以 `--flag=PATH` 形式传入的路径参数（如 `wc --files0-from=...`、`diff --exclude-from=...`）
      const matchedInlineFlag = INLINE_PATH_LONG_FLAGS.find((prefix) => single.startsWith(prefix));
      if (matchedInlineFlag) {
        const inlinePath = single.slice(matchedInlineFlag.length);
        if (inlinePath) {
          checkStaticPathBoundary(ctx, inlinePath, {
            allowDevNull: true,
            allowDash: true,
            isTildeExpansion: ev.hasTildeAfterEquals,
          });
        }
        continue;
      }
      // 跳过带非路径值的常见只读选项（如 `head -n 10`、`stat -c "%n"`、`cut -d , -f 1`、`html-to-markdown -c '~~~'` 等）
      if (
        (canonical === 'head' || canonical === 'tail') && (single === '-n' || single === '-c')
        || canonical === 'stat' && (single === '-c' || single === '--format' || single === '--printf')
        || canonical === 'base64' && (single === '-w' || single === '--wrap')
        || canonical === 'html-to-markdown' && (
          single === '-b' || single === '--bullet'
          || single === '-c' || single === '--code'
          || single === '-r' || single === '--hr'
          || single === '--heading-style'
        )
        || canonical === 'cut' && (single === '-d' || single === '-f' || single === '-c' || single === '-b')
        || canonical === 'paste' && single === '-d'
        || canonical === 'join' && (single === '-t' || single === '-1' || single === '-2' || single === '-j' || single === '-o' || single === '-e')
        || canonical === 'fold' && single === '-w'
        || canonical === 'column' && (single === '-s' || single === '-o' || single === '-c')
        || canonical === 'od' && (single === '-t' || single === '-A' || single === '-N' || single === '-j' || single === '-w')
        || canonical === 'nl' && (single === '-b' || single === '-n' || single === '-s' || single === '-w' || single === '-v' || single === '-i')
        || canonical === 'diff' && (single === '-U' || single === '-C' || single === '-L' || single === '--label')
        || canonical === 'du' && (single === '-d' || single === '--max-depth')
        || canonical === 'tree' && (single === '-L' || single === '-I' || single === '-P')
        || canonical === 'pdf2txt' && (single === '-p' || single === '--pages')
      ) {
        expectValue = true;
      }
      continue;
    }

    checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
  }
}

function classifyLetCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  ctx.hasArithmeticEval = true;
  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);
    const exprText = single ?? collectWordLiteralText(argWord);
    if (HOME_ARITH_MUTATION_RE.test(exprText)) {
      ctx.homeReassigned = true;
    }
    if (single !== undefined) {
      inspectEmbeddedArithText(ctx, single);
      continue;
    }
    if (containsCommandSubstSyntax(exprText)) {
      inspectEmbeddedArithText(ctx, exprText);
    }
    escalate(ctx, 'destructiveOrDynamic');
  }
}

function classifyVarDeclCommand(
  ctx: ClassifierContext,
  canonical: string,
  args: readonly WordNode[],
): void {
  // 仅 `declare` / `typeset` / `local` 支持 `-i`（整数属性）与 `-n`（nameref）；
  // 仅 `declare -p` / `typeset -p` 为纯打印（`export -p` / `readonly -p` / `local -p` 携带参数时仍会执行赋值/改写）；
  // `export -n VAR` 语义为取消导出而非 nameref。
  const supportsTypeAttrs = canonical === 'declare' || canonical === 'typeset' || canonical === 'local';
  const supportsPrintOnlyFlag = canonical === 'declare' || canonical === 'typeset';
  let isInteger = false;
  let isNameref = false;
  let isExportAttr = false;
  let isRemoveExportAttr = false;
  let isPrintOnly = false;
  let afterDoubleDash = false;

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);
    if (!afterDoubleDash && single !== undefined && (single.startsWith('-') || single.startsWith('+')) && single !== '-' && single !== '+') {
      if (single === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (supportsPrintOnlyFlag && single.startsWith('-') && single.includes('p')) {
        isPrintOnly = true;
      }
      if (supportsTypeAttrs && single.startsWith('-')) {
        if (single.includes('i')) isInteger = true;
        if (single.includes('n')) isNameref = true;
        if (single.includes('x')) {
          isExportAttr = true;
          isRemoveExportAttr = false;
        }
      } else if (supportsTypeAttrs && single.startsWith('+') && single.includes('x')) {
        isExportAttr = false;
        isRemoveExportAttr = true;
      }
      continue;
    }

    const lit = collectWordLiteralText(argWord);
    const eqIdx = single !== undefined ? single.indexOf('=') : lit.indexOf('=');

    if (ev.kind === 'dynamic' && !/^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(ev.staticPrefix)) {
      // 动态变量名或动态选项（如 `declare "$v=/etc"`、`export "$v=/etc"`、`declare "$f" x='...'`）：
      // 可能改写 `HOME` / 受保护控制环境变量或开启 `-i`/`-n` 属性，保守置位并升级
      ctx.homeReassigned = true;
      if (!isPrintOnly || eqIdx !== -1) {
        escalate(ctx, 'destructiveOrDynamic');
      }
      if (!afterDoubleDash && supportsTypeAttrs && (ev.staticPrefix === '' || ev.staticPrefix.startsWith('-'))) {
        isInteger = true;
        ctx.hasArithmeticEval = true;
      }
    }

    const lhs = eqIdx === -1 ? (single ?? lit) : (single ?? lit).slice(0, eqIdx);
    const rhs = eqIdx === -1 ? '' : (single ?? lit).slice(eqIdx + 1);
    const varBase = lhs.replace(/\+$/, '').split('[')[0];

    if (varBase === 'HOME') {
      if (eqIdx !== -1) {
        checkVarRhsPath(ctx, ev);
        ctx.homeReassigned = true;
      } else if (canonical === 'local') {
        // 函数内 `local HOME` 会遮蔽并置空外层 `HOME`
        ctx.homeReassigned = true;
      }
    } else if (varBase === 'CDPATH' && eqIdx !== -1) {
      checkCdpathValue(ctx, ev, true);
      ctx.cdpathAssigned = true;
    } else if (
      isProtectedControlEnvVar(varBase)
      && (!isPrintOnly || eqIdx !== -1)
      && (eqIdx !== -1 || canonical === 'export' || canonical === 'local' || isExportAttr || isRemoveExportAttr)
    ) {
      if ((varBase === 'BASH_ENV' || varBase === 'ENV') && eqIdx !== -1) {
        checkVarRhsPath(ctx, ev);
      }
      escalate(ctx, 'destructiveOrDynamic');
    }

    const lhsSubscript = extractBracketSubscript(lhs);
    if (lhsSubscript !== undefined) {
      inspectEmbeddedArithText(ctx, lhsSubscript);
    }

    if (lhs.endsWith('+') || wordHasDynamicConcat(argWord)) {
      ctx.hasDynamicStringConcat = true;
    }
    recordTaintedLiteral(ctx, rhs, 'var');

    if (isInteger) {
      ctx.hasArithmeticEval = true;
      if (rhs) inspectEmbeddedArithText(ctx, rhs);
    }

    if (isNameref) {
      const rhsBase = rhs.split('[')[0];
      if (rhs === '' || rhsBase === 'HOME' || ev.kind === 'dynamic') {
        // `declare -n h=HOME` 或动态/未绑定目标可能间接改写 `HOME`
        ctx.homeReassigned = true;
      }
      if (rhsBase === 'CDPATH') {
        ctx.cdpathAssigned = true;
      } else if (rhs === '' || isProtectedControlEnvVar(rhsBase)) {
        escalate(ctx, 'destructiveOrDynamic');
      }
      // `declare -n r='arr[$(...)]'` 会在读写引用变量时动态求值数组下标
      if (rhs.includes('[') || containsCommandSubstSyntax(rhs)) {
        const refSub = extractBracketSubscript(rhs);
        inspectEmbeddedArithText(ctx, refSub ?? rhs);
        escalate(ctx, 'destructiveOrDynamic');
      } else if (ev.kind === 'dynamic') {
        escalate(ctx, 'destructiveOrDynamic');
      }
    }
  }
}

function classifyUnsetCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let afterDoubleDash = false;
  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);
    if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') afterDoubleDash = true;
      continue;
    }
    if (single !== undefined) {
      const varBase = single.split('[')[0];
      if (varBase === 'HOME') {
        ctx.homeReassigned = true;
      } else if (varBase === 'CDPATH' || isProtectedControlEnvVar(varBase)) {
        escalate(ctx, 'destructiveOrDynamic');
      }
      const sub = extractBracketSubscript(single);
      if (sub !== undefined) {
        inspectEmbeddedArithText(ctx, sub);
      }
      continue;
    }
    // 动态变量名可能清除 `HOME` 或受保护控制环境变量
    ctx.homeReassigned = true;
    escalate(ctx, 'destructiveOrDynamic');
    const lit = collectWordLiteralText(argWord);
    if (lit.includes('[')) {
      const sub = extractBracketSubscript(lit);
      if (sub !== undefined) inspectEmbeddedArithText(ctx, sub);
    }
  }
}

function classifyPrintfCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let expectVarName = false;
  let assignsVar = false;
  let assignsHome = false;
  let assignsEnvPath = false;
  let afterDoubleDash = false;
  let sawDynamicLeadingFlag = false;
  let dynamicPositionalIndex = 0;

  const inspectVarTarget = (word: WordNode, single: string | undefined): void => {
    assignsVar = true;
    if (single === undefined) {
      ctx.homeReassigned = true;
      const lit = collectWordLiteralText(word);
      const sub = extractBracketSubscript(lit);
      if (sub !== undefined) inspectEmbeddedArithText(ctx, sub);
      escalate(ctx, 'destructiveOrDynamic');
      return;
    }
    const targetBase = single.split('[')[0];
    if (targetBase === 'HOME') {
      assignsHome = true;
      ctx.homeReassigned = true;
    } else if (targetBase === 'CDPATH') {
      ctx.cdpathAssigned = true;
    } else if (isProtectedControlEnvVar(targetBase)) {
      if (targetBase === 'BASH_ENV' || targetBase === 'ENV') {
        assignsEnvPath = true;
      }
      escalate(ctx, 'destructiveOrDynamic');
    }
    const sub = extractBracketSubscript(single);
    if (sub !== undefined) {
      inspectEmbeddedArithText(ctx, sub);
    }
  };

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);

    if (expectVarName) {
      expectVarName = false;
      inspectVarTarget(argWord, single);
      continue;
    }
    if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (single === '-v') {
        expectVarName = true;
        continue;
      }
      if (single.startsWith('-v') && single.length > 2) {
        inspectVarTarget(argWord, single.slice(2));
        continue;
      }
      continue;
    }
    if (
      !afterDoubleDash
      && !assignsVar
      && !sawDynamicLeadingFlag
      && dynamicPositionalIndex === 0
      && ev.kind === 'dynamic'
      && (ev.staticPrefix === '' || ev.staticPrefix.startsWith('-'))
    ) {
      // 动态首参可能是 `-v`（如 `f=-v; printf "$f" 'a[$(...)]' 1`）；保留普通 `printf "$fmt" "$x"` 为 `readonly`
      sawDynamicLeadingFlag = true;
      if (ev.staticPrefix.startsWith('-v')) {
        inspectVarTarget(argWord, undefined);
      }
      continue;
    }

    if (sawDynamicLeadingFlag && dynamicPositionalIndex === 0) {
      const candidate = single ?? collectWordLiteralText(argWord);
      const candidateBase = candidate.split('[')[0];
      if (candidateBase === 'HOME') {
        assignsHome = true;
        ctx.homeReassigned = true;
      } else if (candidateBase === 'CDPATH') {
        ctx.cdpathAssigned = true;
      } else if (isProtectedControlEnvVar(candidateBase)) {
        if (candidateBase === 'BASH_ENV' || candidateBase === 'ENV') {
          assignsEnvPath = true;
        }
        escalate(ctx, 'destructiveOrDynamic');
      }
      if (candidate.includes('[') && (containsCommandSubstSyntax(candidate) || ev.kind === 'dynamic')) {
        inspectVarRefSubscript(ctx, argWord);
      }
    }
    dynamicPositionalIndex += 1;

    if (assignsHome || assignsEnvPath) {
      if (ev.kind === 'dynamic') {
        checkDynamicPathHint(ctx, ev);
      } else {
        for (const val of ev.values) {
          if (val.startsWith('/') || val.startsWith('~') || val.includes('..') || hasForbiddenPathSegment(val)) {
            checkStaticPathBoundary(ctx, val, { isTildeExpansion: ev.hasLeadingTildeExpansion });
          }
        }
      }
    }

    const lit = collectWordLiteralText(argWord);
    if (wordHasDynamicConcat(argWord)) {
      ctx.hasDynamicStringConcat = true;
    }
    if (assignsVar || sawDynamicLeadingFlag) {
      recordTaintedLiteral(ctx, lit, 'var');
      if (lit.includes('%')) ctx.hasDynamicStringConcat = true;
      if (PRINTF_NUMERIC_ESCAPE_RE.test(lit)) {
        ctx.hasPrintfVarEscape = true;
        const decoded = decodePrintfNumericEscapes(lit);
        recordTaintedLiteral(ctx, decoded, 'var');
      }
    }
    if (!assignsVar) {
      recordTaintedLiteral(ctx, lit, 'output');
      if (lit.includes('%')) ctx.hasDynamicStringConcat = true;
      if (PRINTF_NUMERIC_ESCAPE_RE.test(lit)) {
        ctx.hasOutputEscape = true;
        const decoded = decodePrintfNumericEscapes(lit);
        recordTaintedLiteral(ctx, decoded, 'output');
      }
    }
  }
}

function classifyEchoCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let interpretsEscapes = false;
  let parsingFlags = true;

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);
    if (parsingFlags && single !== undefined && /^-[neE]+$/.test(single)) {
      if (single.includes('e')) interpretsEscapes = true;
      if (single.includes('E')) interpretsEscapes = false;
      continue;
    }
    parsingFlags = false;
    if (wordHasDynamicConcat(argWord)) {
      ctx.hasDynamicStringConcat = true;
    }
    const lit = collectWordLiteralText(argWord);
    recordTaintedLiteral(ctx, lit, 'output');
    if (interpretsEscapes && PRINTF_NUMERIC_ESCAPE_RE.test(lit)) {
      ctx.hasOutputEscape = true;
      const decoded = decodePrintfNumericEscapes(lit);
      recordTaintedLiteral(ctx, decoded, 'output');
    }
  }
}

function classifySetCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  for (const argWord of args) {
    const lit = collectWordLiteralText(argWord);
    recordTaintedLiteral(ctx, lit, 'var');
  }
}

function classifyGetoptsCommand(ctx: ClassifierContext, args: readonly WordNode[]): void {
  let start = 0;
  if (args[0] && getSingleStaticValue(evaluateWord(args[0])) === '--') {
    start = 1;
  }
  const targetWord = args[start + 1];
  if (!targetWord) return;
  const single = getSingleStaticValue(evaluateWord(targetWord));
  if (single === undefined) {
    ctx.homeReassigned = true;
    escalate(ctx, 'destructiveOrDynamic');
    const lit = collectWordLiteralText(targetWord);
    const sub = extractBracketSubscript(lit);
    if (sub !== undefined) {
      inspectEmbeddedArithText(ctx, sub);
    }
    return;
  }
  const targetBase = single.split('[')[0];
  if (targetBase === 'HOME') {
    ctx.homeReassigned = true;
  } else if (targetBase === 'CDPATH') {
    ctx.cdpathAssigned = true;
  } else if (isProtectedControlEnvVar(targetBase)) {
    escalate(ctx, 'destructiveOrDynamic');
  }
  const sub = extractBracketSubscript(single);
  if (sub !== undefined) {
    inspectEmbeddedArithText(ctx, sub);
  }
}

function classifyReadCommand(
  ctx: ClassifierContext,
  canonical: string,
  args: readonly WordNode[],
): void {
  ctx.hasOutputCapture = true;
  let afterDoubleDash = false;
  let expectNonVarValue = false;
  let expectVarTarget = false;

  const inspectTargetVar = (word: WordNode, single: string | undefined): void => {
    if (single !== undefined) {
      const targetBase = single.split('[')[0];
      if (targetBase === 'HOME') {
        ctx.homeReassigned = true;
      } else if (targetBase === 'CDPATH') {
        ctx.cdpathAssigned = true;
      } else if (isProtectedControlEnvVar(targetBase)) {
        escalate(ctx, 'destructiveOrDynamic');
      }
      const sub = extractBracketSubscript(single);
      if (sub !== undefined) {
        inspectEmbeddedArithText(ctx, sub);
      }
      return;
    }
    ctx.homeReassigned = true;
    escalate(ctx, 'destructiveOrDynamic');
    const lit = collectWordLiteralText(word);
    const sub = extractBracketSubscript(lit);
    if (sub !== undefined) {
      inspectEmbeddedArithText(ctx, sub);
    }
  };

  for (const argWord of args) {
    const ev = evaluateWord(argWord);
    const single = getSingleStaticValue(ev);

    if (expectNonVarValue) {
      expectNonVarValue = false;
      continue;
    }
    if (expectVarTarget) {
      expectVarTarget = false;
      inspectTargetVar(argWord, single);
      continue;
    }

    if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
      if (single === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!single.startsWith('--')) {
        for (let idx = 1; idx < single.length; idx++) {
          const flag = single[idx];
          if (canonical === 'read') {
            if (flag === 'a') {
              const inlineArr = single.slice(idx + 1);
              if (inlineArr) inspectTargetVar(argWord, inlineArr);
              else expectVarTarget = true;
              break;
            }
            if (flag === 'd' || flag === 'i' || flag === 'n' || flag === 'N' || flag === 'p' || flag === 't' || flag === 'u') {
              if (idx === single.length - 1) expectNonVarValue = true;
              break;
            }
          } else {
            // `mapfile` / `readarray`：`-C CALLBACK` 会在读取周期动态执行回调命令
            if (flag === 'C') {
              escalate(ctx, 'destructiveOrDynamic');
              if (idx === single.length - 1) expectNonVarValue = true;
              break;
            }
            if (flag === 'd' || flag === 'n' || flag === 'O' || flag === 's' || flag === 'u' || flag === 'c') {
              if (idx === single.length - 1) expectNonVarValue = true;
              break;
            }
          }
        }
      }
      continue;
    }

    inspectTargetVar(argWord, single);
  }
}

function classifyShellInvoker(
  ctx: ClassifierContext,
  canonical: string,
  args: readonly WordNode[],
): void {
  escalate(ctx, 'destructiveOrDynamic');
  if (canonical === 'eval') {
    const staticRun: string[] = [];
    const flushStaticRun = (): void => {
      if (staticRun.length > 0) {
        inspectNestedScriptText(ctx, staticRun.join(' '));
        staticRun.length = 0;
      }
    };
    for (const argWord of args) {
      const ev = evaluateWord(argWord);
      const single = getSingleStaticValue(ev);
      if (single !== undefined) {
        staticRun.push(single);
      } else {
        flushStaticRun();
        scanOpaqueCommandArgs(ctx, [argWord]);
      }
    }
    flushStaticRun();
    return;
  }
  if (canonical === 'sh' || canonical === 'bash' || canonical === 'dash' || canonical === 'zsh') {
    let expectScript = false;
    let expectOptionName = false;
    let expectFile = false;
    let afterDoubleDash = false;
    for (const argWord of args) {
      const ev = evaluateWord(argWord);
      const single = getSingleStaticValue(ev);
      if (expectOptionName) {
        expectOptionName = false;
        continue;
      }
      if (expectFile) {
        expectFile = false;
        checkEvaluatedPath(ctx, ev);
        continue;
      }
      if (expectScript) {
        expectScript = false;
        if (single !== undefined) {
          inspectNestedScriptText(ctx, single);
        } else if (ev.kind === 'dynamic') {
          checkDynamicPathHint(ctx, ev);
        }
        continue;
      }
      if (!afterDoubleDash && single !== undefined && (single.startsWith('-') || single.startsWith('+')) && single !== '-' && single !== '+') {
        if (single === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (single === '-o' || single === '+o') {
          expectOptionName = true;
          continue;
        }
        if (single === '--rcfile' || single === '--init-file') {
          expectFile = true;
          continue;
        }
        if (single.startsWith('--rcfile=') || single.startsWith('--init-file=')) {
          checkStaticPathBoundary(ctx, single.slice(single.indexOf('=') + 1), {
            isTildeExpansion: ev.hasTildeAfterEquals,
          });
          continue;
        }
        if (single === '-c' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(single)) {
          expectScript = true;
        }
        continue;
      }
      // `sh script.sh`：校验脚本文件路径边界
      checkEvaluatedPath(ctx, ev);
      break;
    }
    return;
  }
  if (canonical === 'source' || canonical === '.') {
    if (args[0]) checkEvaluatedPath(ctx, evaluateWord(args[0]));
    return;
  }
  if (canonical === 'xargs') {
    // 扫描 xargs 目标子命令与路径，拦截如 `xargs rm -rf /` 或 `xargs cat ~/.cebian/memories/a`
    let expectValue = false;
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i++) {
      const ev = evaluateWord(args[i]);
      const single = getSingleStaticValue(ev);
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
        if (single === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (single === '-I' || single === '-n' || single === '-L' || single === '-P' || single === '-d' || single === '-s' || single === '-E') {
          expectValue = true;
        }
        continue;
      }
      classifyWrappedCommand(ctx, args[i], args.slice(i + 1));
      break;
    }
    return;
  }
  if (canonical === 'exec') {
    let i = 0;
    while (i < args.length) {
      const single = getSingleStaticValue(evaluateWord(args[i]));
      if (single === '-a') {
        i += 2;
        continue;
      }
      if (single === '-c' || single === '-l') {
        i += 1;
        continue;
      }
      if (single === '--') {
        i += 1;
        break;
      }
      break;
    }
    if (i < args.length) {
      classifyWrappedCommand(ctx, args[i], args.slice(i + 1));
    }
  }
}

function classifySimpleCommandParts(
  ctx: ClassifierContext,
  nameWord: WordNode,
  args: readonly WordNode[],
  options: { bypassFunctions?: boolean } = {},
): void {
  const evaluatedName = evaluateWord(nameWord);
  // `just-bash` 会把单字符命令名 `[` 词法化为 `GlobPart("[")`，但它是 POSIX `test` 别名而非通配符命令名。
  const staticName = getSingleStaticValue(evaluatedName)
    ?? (evaluatedName.kind === 'static' && evaluatedName.values.length === 1 && evaluatedName.values[0] === '['
      ? '['
      : undefined);

  if (staticName === undefined) {
    // 动态命令名（如 `$c a.txt`、`$(echo rm) a.txt`、`r*`）一律按高风险处理，并检查所有参数路径
    escalate(ctx, 'destructiveOrDynamic');
    if (evaluatedName.kind === 'dynamic') checkDynamicPathHint(ctx, evaluatedName);
    scanOpaqueCommandArgs(ctx, args);
    return;
  }

  const { canonical, hasExplicitPath } = normalizeCommandName(staticName);
  if (hasExplicitPath) {
    checkStaticPathBoundary(ctx, staticName, {
      isTildeExpansion: evaluatedName.hasLeadingTildeExpansion,
    });
    escalate(ctx, 'destructiveOrDynamic');
    scanOpaqueCommandArgs(ctx, args);
    return;
  }

  // 1. 联网命令：标记本次需要网络，按高风险人工审批，并检查参数中的输出路径边界
  if (NETWORK_COMMANDS.has(canonical)) {
    ctx.usesNetwork = true;
    // 联网命令可能写文件（-o / -O），按工作区写入计；删除与动态命令仍按更严格级别处理。
    escalate(ctx, 'workspaceWrite');
    scanOpaqueCommandArgs(ctx, args);
    return;
  }

  // 1.5 调用已定义的用户函数（即使遮蔽了 `cd` 或只读内置命令）：
  // 先在调用点 `currentCwd` 下复检函数体（防 `cd sub; f() { cat ../escape; }; cd ..; f`），再保守升级并重置 cwd 至根深度 0
  if (!options.bypassFunctions && !staticName.includes('/') && ctx.definedFunctions.has(canonical)) {
    escalate(ctx, 'destructiveOrDynamic');
    scanOpaqueCommandArgs(ctx, args);
    const fn = ctx.definedFunctions.get(canonical);
    if (fn && !ctx.fnCallStack.has(canonical)) {
      ctx.fnCallStack.add(canonical);
      try {
        visitCommand(ctx, fn.body);
      } finally {
        ctx.fnCallStack.delete(canonical);
      }
    }
    ctx.currentCwd = ctx.workspaceRoot;
    return;
  }

  // 2. 包装命令递归展开（`command` / `builtin` / `env` / `timeout` / `time`）
  if (canonical === 'command') {
    let queryOnly = false;
    let i = 0;
    while (i < args.length) {
      const single = getSingleStaticValue(evaluateWord(args[i]));
      if (single === '--') {
        i += 1;
        break;
      }
      if (single && /^-[pvV]+$/.test(single)) {
        if (single.includes('v') || single.includes('V')) {
          queryOnly = true;
        }
        i += 1;
        continue;
      }
      break;
    }
    if (!queryOnly) {
      classifyWrappedCommand(ctx, args[i], args.slice(i + 1), { bypassFunctions: true });
    }
    return;
  }

  if (canonical === 'builtin') {
    let i = 0;
    if (args[0] && getSingleStaticValue(evaluateWord(args[0])) === '--') i = 1;
    classifyWrappedCommand(ctx, args[i], args.slice(i + 1), { bypassFunctions: true });
    return;
  }

  if (canonical === 'env') {
    const savedHomeReassigned = ctx.homeReassigned;
    let i = 0;
    let expectUnset = false;
    let expectChdir = false;
    let expectSplitString = false;
    let overrideCwd: string | undefined;

    const applyEnvChdir = (rawDir: string | undefined, isTildeExpansion?: boolean): void => {
      if (rawDir === undefined) {
        overrideCwd = ctx.workspaceRoot;
        return;
      }
      if (rawDir === '~' || rawDir.startsWith('~/')) {
        if (ctx.homeReassigned || !isTildeExpansion) {
          overrideCwd = ctx.workspaceRoot;
        } else {
          const rel = rawDir === '~' ? '' : rawDir.slice(1).replace(/^\/+/, '');
          overrideCwd = rel ? normalizePath(`${ctx.workspaceRoot}/${rel}`) : ctx.workspaceRoot;
        }
      } else if (rawDir.startsWith('/')) {
        overrideCwd = normalizePath(rawDir);
      } else {
        overrideCwd = normalizePath(`${ctx.currentCwd}/${rawDir}`);
      }
    };

    try {
      while (i < args.length) {
        const ev = evaluateWord(args[i]);
        const single = getSingleStaticValue(ev);
        if (expectUnset) {
          expectUnset = false;
          if (single === undefined) {
            ctx.homeReassigned = true;
            escalate(ctx, 'destructiveOrDynamic');
          } else if (single === 'HOME') {
            ctx.homeReassigned = true;
          } else if (single === 'CDPATH' || isProtectedControlEnvVar(single)) {
            escalate(ctx, 'destructiveOrDynamic');
          }
          i += 1;
          continue;
        }
        if (expectChdir) {
          expectChdir = false;
          const kind = checkEvaluatedPath(ctx, ev);
          if (kind !== 'blocked') {
            applyEnvChdir(single, ev.hasLeadingTildeExpansion);
          }
          i += 1;
          continue;
        }
        if (expectSplitString) {
          expectSplitString = false;
          escalate(ctx, 'destructiveOrDynamic');
          if (single !== undefined) inspectNestedScriptText(ctx, single);
          i += 1;
          continue;
        }
        if (single === '--') {
          i += 1;
          break;
        }
        if (single === '-' || single === '--ignore-environment') {
          ctx.homeReassigned = true;
          i += 1;
          continue;
        }
        if (single === '-u' || single === '--unset') {
          expectUnset = true;
          i += 1;
          continue;
        }
        if (single?.startsWith('--unset=')) {
          const unsetName = single.slice('--unset='.length);
          if (unsetName === 'HOME') {
            ctx.homeReassigned = true;
          } else if (unsetName === 'CDPATH' || isProtectedControlEnvVar(unsetName)) {
            escalate(ctx, 'destructiveOrDynamic');
          }
          i += 1;
          continue;
        }
        if (single === '-C' || single === '--chdir') {
          expectChdir = true;
          i += 1;
          continue;
        }
        if (single?.startsWith('--chdir=')) {
          const dir = single.slice('--chdir='.length);
          const kind = checkStaticPathBoundary(ctx, dir, { isTildeExpansion: ev.hasTildeAfterEquals });
          if (kind !== 'blocked') applyEnvChdir(dir, ev.hasTildeAfterEquals);
          i += 1;
          continue;
        }
        if (single === '-S' || single === '--split-string') {
          escalate(ctx, 'destructiveOrDynamic');
          expectSplitString = true;
          i += 1;
          continue;
        }
        if (single?.startsWith('--split-string=')) {
          escalate(ctx, 'destructiveOrDynamic');
          inspectNestedScriptText(ctx, single.slice('--split-string='.length));
          i += 1;
          continue;
        }
        if (single && single.startsWith('-') && !single.startsWith('--')) {
          // 逐字符解析短选项：`-u`/`-C`/`-S` 会消费同参数剩余字符，防止 `-uS` 或 `-C/tmp/Split` 误判为 `-S`
          for (let idx = 1; idx < single.length; idx++) {
            const flag = single[idx];
            if (flag === 'i') {
              ctx.homeReassigned = true;
              continue;
            }
            if (flag === 'u') {
              const inlineVar = single.slice(idx + 1);
              if (inlineVar) {
                if (inlineVar === 'HOME') ctx.homeReassigned = true;
                else if (inlineVar === 'CDPATH' || isProtectedControlEnvVar(inlineVar)) {
                  escalate(ctx, 'destructiveOrDynamic');
                }
              } else {
                expectUnset = true;
              }
              break;
            }
            if (flag === 'C') {
              const inlineDir = single.slice(idx + 1);
              if (inlineDir) {
                const kind = checkStaticPathBoundary(ctx, inlineDir);
                if (kind !== 'blocked') applyEnvChdir(inlineDir, false);
              } else {
                expectChdir = true;
              }
              break;
            }
            if (flag === 'S') {
              escalate(ctx, 'destructiveOrDynamic');
              const inlineSplit = single.slice(idx + 1);
              if (inlineSplit) inspectNestedScriptText(ctx, inlineSplit);
              else expectSplitString = true;
              break;
            }
          }
          i += 1;
          continue;
        }
        if (ev.kind === 'dynamic') {
          if (ev.staticPrefix.startsWith('HOME=')) {
            checkVarRhsPath(ctx, ev);
            ctx.homeReassigned = true;
            i += 1;
            continue;
          }
          if (ev.staticPrefix.startsWith('CDPATH=')) {
            checkCdpathValue(ctx, ev, true);
            ctx.cdpathAssigned = true;
            i += 1;
            continue;
          }
          if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(ev.staticPrefix)) {
            const varName = ev.staticPrefix.slice(0, ev.staticPrefix.indexOf('='));
            if (isProtectedControlEnvVar(varName)) {
              if (varName === 'BASH_ENV' || varName === 'ENV') {
                checkVarRhsPath(ctx, ev);
              }
              escalate(ctx, 'destructiveOrDynamic');
            }
            i += 1;
            continue;
          }
          if (ev.staticPrefix.startsWith('-C')) {
            checkDynamicPathHint(ctx, {
              kind: 'dynamic',
              staticPrefix: ev.staticPrefix.slice(2),
              staticSegments: ev.staticSegments,
            });
            overrideCwd = ctx.workspaceRoot;
            i += 1;
            continue;
          }
          if (ev.staticPrefix.startsWith('--chdir=')) {
            checkDynamicPathHint(ctx, {
              kind: 'dynamic',
              staticPrefix: ev.staticPrefix.slice('--chdir='.length),
              staticSegments: ev.staticSegments,
              hasLeadingTildeExpansion: ev.hasTildeAfterEquals,
            });
            overrideCwd = ctx.workspaceRoot;
            i += 1;
            continue;
          }
          if (ev.staticPrefix.startsWith('-u') || ev.staticPrefix.startsWith('--unset=')) {
            ctx.homeReassigned = true;
            escalate(ctx, 'destructiveOrDynamic');
            i += 1;
            continue;
          }
          if (ev.staticPrefix.startsWith('-S') || ev.staticPrefix.startsWith('--split-string=')) {
            escalate(ctx, 'destructiveOrDynamic');
            i += 1;
            continue;
          }
          break;
        }
        if (single && /^[A-Za-z_][A-Za-z0-9_]*=/.test(single)) {
          const varName = single.slice(0, single.indexOf('='));
          if (varName === 'HOME') {
            checkVarRhsPath(ctx, ev);
            ctx.homeReassigned = true;
          } else if (varName === 'CDPATH') {
            checkCdpathValue(ctx, ev, true);
            ctx.cdpathAssigned = true;
          } else if (isProtectedControlEnvVar(varName)) {
            if (varName === 'BASH_ENV' || varName === 'ENV') {
              checkVarRhsPath(ctx, ev);
            }
            escalate(ctx, 'destructiveOrDynamic');
          }
          i += 1;
          continue;
        }
        break;
      }
      if (i < args.length) {
        const savedCwd = ctx.currentCwd;
        if (overrideCwd !== undefined) ctx.currentCwd = overrideCwd;
        try {
          classifyWrappedCommand(ctx, args[i], args.slice(i + 1), { bypassFunctions: true });
        } finally {
          ctx.currentCwd = savedCwd;
        }
      }
    } finally {
      ctx.homeReassigned = savedHomeReassigned;
    }
    return;
  }

  if (canonical === 'timeout') {
    let i = 0;
    let expectVal = false;
    let sawDuration = false;
    while (i < args.length) {
      const single = getSingleStaticValue(evaluateWord(args[i]));
      if (expectVal) {
        expectVal = false;
        i += 1;
        continue;
      }
      if (!sawDuration && single && single.startsWith('-')) {
        if (single === '--') {
          i += 1;
          break;
        }
        if (single === '-s' || single === '-k' || single === '--signal' || single === '--kill-after') {
          expectVal = true;
        }
        i += 1;
        continue;
      }
      if (!sawDuration) {
        sawDuration = true;
        i += 1;
        continue;
      }
      break;
    }
    if (i < args.length) {
      classifyWrappedCommand(ctx, args[i], args.slice(i + 1));
    } else {
      escalate(ctx, 'destructiveOrDynamic');
    }
    return;
  }

  if (canonical === 'time') {
    let i = 0;
    while (i < args.length) {
      const single = getSingleStaticValue(evaluateWord(args[i]));
      if (single === '-p') {
        i += 1;
        continue;
      }
      if (single === '--') {
        i += 1;
        break;
      }
      break;
    }
    classifyWrappedCommand(ctx, args[i], args.slice(i + 1));
    return;
  }

  // 3. 删除 / 动态执行命令
  if (DESTRUCTIVE_OR_DYNAMIC_COMMANDS.has(canonical)) {
    if (RM_COMMANDS.has(canonical)) {
      escalate(ctx, 'destructiveOrDynamic');
      let afterDoubleDash = false;
      for (const argWord of args) {
        const ev = evaluateWord(argWord);
        const single = getSingleStaticValue(ev);
        if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
          if (single === '--') afterDoubleDash = true;
          continue;
        }
        checkEvaluatedPath(ctx, ev, { allowDevNull: false, forbidRootRemoval: true });
      }
      return;
    }
    classifyShellInvoker(ctx, canonical, args);
    return;
  }

  // 4. 明确写工作区的命令
  if (WORKSPACE_WRITE_COMMANDS.has(canonical)) {
    escalate(ctx, 'workspaceWrite');
    let afterDoubleDash = false;
    let expectValue = false;
    let argIndex = 0;
    for (const argWord of args) {
      const ev = evaluateWord(argWord);
      const single = getSingleStaticValue(ev);
      if (expectValue) {
        expectValue = false;
        continue;
      }
      if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
        if (single === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (
          (canonical === 'cp' || canonical === 'mv' || canonical === 'ln' || canonical === 'install')
          && single.startsWith('--target-directory=')
        ) {
          checkStaticPathBoundary(ctx, single.slice('--target-directory='.length), {
            isTildeExpansion: ev.hasTildeAfterEquals,
          });
          continue;
        }
        if (
          (canonical === 'cp' || canonical === 'mv' || canonical === 'ln' || canonical === 'install')
          && single.startsWith('-t')
          && single.length > 2
        ) {
          checkStaticPathBoundary(ctx, single.slice(2));
          continue;
        }
        if (
          (canonical === 'touch' || canonical === 'chmod' || canonical === 'chown' || canonical === 'chgrp' || canonical === 'truncate')
          && single.startsWith('--reference=')
        ) {
          checkStaticPathBoundary(ctx, single.slice('--reference='.length), {
            allowDevNull: true,
            isTildeExpansion: ev.hasTildeAfterEquals,
          });
          continue;
        }
        if (
          (canonical === 'touch' || canonical === 'truncate')
          && single.startsWith('-r')
          && single.length > 2
        ) {
          checkStaticPathBoundary(ctx, single.slice(2), { allowDevNull: true });
          continue;
        }
        if (
          (canonical === 'truncate' && (single === '-s' || single === '--size'))
          || (canonical === 'mkdir' && (single === '-m' || single === '--mode'))
          || (canonical === 'touch' && (single === '-t' || single === '-d' || single === '--date'))
        ) {
          expectValue = true;
        }
        continue;
      }
      // `chmod MODE FILE...` / `chown OWNER FILE...`：仅跳过纯权限/属主字面量，防止 `chmod -x ../../escape` 漏检路径
      if (
        argIndex === 0
        && single !== undefined
        && (
          (canonical === 'chmod' && /^(?:[0-7]{3,4}|[ugoa]*[+-=][rwxXstugo,+-=]+)$/.test(single))
          || ((canonical === 'chown' || canonical === 'chgrp') && !single.includes('/') && !single.startsWith('~') && !single.includes('..'))
        )
      ) {
        argIndex += 1;
        continue;
      }
      argIndex += 1;
      const allowDevNull = canonical === 'tee' || canonical === 'cp';
      checkEvaluatedPath(ctx, ev, { allowDevNull, allowDash: canonical === 'tee' });
    }
    return;
  }

  // 5. 按参数决定是否写文件的上下文敏感命令
  switch (canonical) {
    case 'sed':
      classifySedCommand(ctx, args);
      return;
    case 'awk':
      classifyAwkCommand(ctx, args);
      return;
    case 'sort':
      classifySortCommand(ctx, args);
      return;
    case 'gzip':
    case 'gunzip':
      classifyGzipCommand(ctx, args);
      return;
    case 'find':
      classifyFindCommand(ctx, args);
      return;
    case 'grep':
    case 'egrep':
    case 'fgrep':
    case 'rg':
      classifyGrepCommand(ctx, canonical, args);
      return;
    case 'jq':
      classifyJqCommand(ctx, args);
      return;
    case 'dd':
      classifyDdCommand(ctx, args);
      return;
    case 'mktemp':
      classifyMktempCommand(ctx, args);
      return;
    case 'cd':
    case 'pushd':
      classifyCdCommand(ctx, args);
      return;
    case 'popd':
      // `popd` 会弹出目录栈并降低当前深度，保守回退至根深度 0，防止后续 `../escape` 漏检
      ctx.currentCwd = ctx.workspaceRoot;
      return;
    case 'let':
      classifyLetCommand(ctx, args);
      return;
    case 'declare':
    case 'typeset':
    case 'local':
    case 'readonly':
    case 'export':
      classifyVarDeclCommand(ctx, canonical, args);
      return;
    case 'unset':
      classifyUnsetCommand(ctx, args);
      return;
    case 'printf':
      classifyPrintfCommand(ctx, args);
      return;
    case 'echo':
      classifyEchoCommand(ctx, args);
      return;
    case 'set':
      classifySetCommand(ctx, args);
      return;
    case 'getopts':
      classifyGetoptsCommand(ctx, args);
      return;
    case 'read':
    case 'mapfile':
    case 'readarray':
      classifyReadCommand(ctx, canonical, args);
      return;
    case 'uniq':
      classifyUniqCommand(ctx, args);
      return;
    case 'split': {
      escalate(ctx, 'workspaceWrite');
      let afterDoubleDash = false;
      for (const argWord of args) {
        const ev = evaluateWord(argWord);
        const single = getSingleStaticValue(ev);
        if (!afterDoubleDash && single !== undefined && single.startsWith('-')) {
          if (single === '--') afterDoubleDash = true;
          else if (single === '--filter' || single.startsWith('--filter=')) {
            escalate(ctx, 'destructiveOrDynamic');
          }
          continue;
        }
        checkEvaluatedPath(ctx, ev, { allowDevNull: true, allowDash: true });
      }
      return;
    }
    case 'tree':
    case 'base64':
    case 'html-to-markdown':
      classifyReadonlyFileCommand(ctx, canonical, args);
      return;
    case 'history': {
      let afterDoubleDash = false;
      for (const argWord of args) {
        const ev = evaluateWord(argWord);
        const single = getSingleStaticValue(ev);
        if (!afterDoubleDash && single !== undefined && single.startsWith('-') && single !== '-') {
          if (single === '--') {
            afterDoubleDash = true;
            continue;
          }
          if (!single.startsWith('--') && /[wac]/.test(single.slice(1))) {
            escalate(ctx, 'workspaceWrite');
          }
          continue;
        }
        if (single === undefined || !/^\d+$/.test(single)) {
          checkEvaluatedPath(ctx, ev, { allowDevNull: true });
        }
      }
      return;
    }
    case 'test':
    case '[':
      classifyTestCommand(ctx, canonical, args);
      return;
    default:
      break;
  }

  // 6. 已验证的纯只读文件命令
  if (READONLY_FILE_COMMANDS.has(canonical)) {
    classifyReadonlyFileCommand(ctx, canonical, args);
    return;
  }

  // 7. 已验证的纯只读非文件命令/内置语句
  if (READONLY_NON_FILE_COMMANDS.has(canonical)) {
    return;
  }

  // 8. 未知命令：无法静态证明只读或目录不变，保守升级并回退 cwd 至根深度 0
  escalate(ctx, 'destructiveOrDynamic');
  ctx.currentCwd = ctx.workspaceRoot;
  scanOpaqueCommandArgs(ctx, args);
}

// ─── AST 遍历器 ───

function inspectAssignments(
  ctx: ClassifierContext,
  assignments: readonly AssignmentNode[],
  commandName?: string,
): void {
  for (const assign of assignments) {
    const varBase = assign.name.split('[')[0];
    const isHomeAssign = varBase === 'HOME';
    const isCdpathAssign = varBase === 'CDPATH';
    const isGuardedControlVar = isProtectedControlEnvVar(varBase)
      && !(varBase === 'IFS' && commandName === 'read');
    const nameSubscript = extractBracketSubscript(assign.name);
    if (nameSubscript !== undefined) {
      inspectEmbeddedArithText(ctx, nameSubscript);
    }
    if (assign.append) {
      ctx.hasDynamicStringConcat = true;
    }
    if (assign.value) {
      inspectWordExpansions(ctx, assign.value);
      if (wordHasDynamicConcat(assign.value)) {
        ctx.hasDynamicStringConcat = true;
      }
      if (isHomeAssign) {
        checkEvaluatedPath(ctx, evaluateWord(assign.value));
      } else if (isCdpathAssign) {
        checkCdpathValue(ctx, evaluateWord(assign.value));
      } else if (varBase === 'BASH_ENV' || varBase === 'ENV') {
        checkEvaluatedPath(ctx, evaluateWord(assign.value));
      }
      const lit = collectWordLiteralText(assign.value);
      recordTaintedLiteral(ctx, lit, 'var');
    }
    if (assign.array) {
      for (const item of assign.array) {
        inspectWordExpansions(ctx, item);
        if (wordHasDynamicConcat(item)) {
          ctx.hasDynamicStringConcat = true;
        }
        if (isHomeAssign) {
          checkEvaluatedPath(ctx, evaluateWord(item));
        } else if (isCdpathAssign) {
          checkCdpathValue(ctx, evaluateWord(item));
        } else if (varBase === 'BASH_ENV' || varBase === 'ENV') {
          checkEvaluatedPath(ctx, evaluateWord(item));
        }
        const lit = collectWordLiteralText(item);
        recordTaintedLiteral(ctx, lit, 'var');
      }
    }
    if (isHomeAssign) {
      ctx.homeReassigned = true;
    }
    if (isCdpathAssign) {
      ctx.cdpathAssigned = true;
    }
    if (isGuardedControlVar) {
      escalate(ctx, 'destructiveOrDynamic');
    }
  }
}

function inspectConditionalExpr(ctx: ClassifierContext, expr: ConditionalExpressionNode): void {
  switch (expr.type) {
    case 'CondBinary':
      inspectWordExpansions(ctx, expr.left);
      inspectWordExpansions(ctx, expr.right);
      if (FILE_TEST_BINARY_OPS.has(expr.operator)) {
        checkEvaluatedPath(ctx, evaluateWord(expr.left), { allowDevNull: true });
        checkEvaluatedPath(ctx, evaluateWord(expr.right), { allowDevNull: true });
      } else if (NUMERIC_COND_OPS.has(expr.operator)) {
        ctx.hasArithmeticEval = true;
        inspectEmbeddedArithText(ctx, collectWordLiteralText(expr.left));
        inspectEmbeddedArithText(ctx, collectWordLiteralText(expr.right));
      }
      return;
    case 'CondUnary':
      inspectWordExpansions(ctx, expr.operand);
      if (FILE_TEST_UNARY_OPS.has(expr.operator)) {
        checkEvaluatedPath(ctx, evaluateWord(expr.operand), { allowDevNull: true });
      } else if (expr.operator === '-v' || expr.operator === '-R') {
        inspectVarRefSubscript(ctx, expr.operand);
      }
      return;
    case 'CondNot':
      inspectConditionalExpr(ctx, expr.operand);
      return;
    case 'CondAnd':
    case 'CondOr':
      inspectConditionalExpr(ctx, expr.left);
      inspectConditionalExpr(ctx, expr.right);
      return;
    case 'CondGroup':
      inspectConditionalExpr(ctx, expr.expression);
      return;
    case 'CondWord':
      inspectWordExpansions(ctx, expr.word);
      return;
    default:
      assertNever(expr);
  }
}

/** 遍历单条管道并结合取反标志 `!` 计算成功/失败分支的保守目录。 */
function visitPipelineWithOutcome(
  ctx: ClassifierContext,
  pipeline: PipelineNode,
): { successCwd: string; failCwd: string } {
  const entryCwd = ctx.currentCwd;
  visitPipeline(ctx, pipeline);
  const after = ctx.currentCwd;
  const conservative = joinConservativeCwd(ctx.workspaceRoot, [entryCwd, after]);
  if (pipeline.negated) {
    // `! cmd` 成功意味着原命令失败（目录可能仍停在 `entryCwd`），需对成功/失败双路径取保守交集
    return { successCwd: conservative, failCwd: conservative };
  }
  return { successCwd: after, failCwd: conservative };
}

function visitStatements(
  ctx: ClassifierContext,
  statements: readonly StatementNode[],
): { successCwd: string; failCwd: string } {
  const initialCwd = ctx.currentCwd;
  let lastSuccessCwd = initialCwd;
  let lastFailCwd = initialCwd;
  const possibleFailCwds: string[] = [initialCwd];

  for (const stmt of statements) {
    if (stmt.deferredError) {
      escalate(ctx, 'destructiveOrDynamic');
    }
    if (stmt.background) {
      escalate(ctx, 'destructiveOrDynamic');
    }
    if (stmt.pipelines.length === 0) continue;

    let { successCwd, failCwd } = visitPipelineWithOutcome(ctx, stmt.pipelines[0]);

    for (let i = 0; i < stmt.operators.length; i++) {
      const op = stmt.operators[i];
      const nextPipeline = stmt.pipelines[i + 1];
      if (!nextPipeline) break;

      if (op === '&&') {
        ctx.currentCwd = successCwd;
        const next = visitPipelineWithOutcome(ctx, nextPipeline);
        failCwd = joinConservativeCwd(ctx.workspaceRoot, [failCwd, next.failCwd]);
        successCwd = next.successCwd;
      } else if (op === '||') {
        ctx.currentCwd = failCwd;
        const next = visitPipelineWithOutcome(ctx, nextPipeline);
        successCwd = joinConservativeCwd(ctx.workspaceRoot, [successCwd, next.successCwd]);
        failCwd = joinConservativeCwd(ctx.workspaceRoot, [failCwd, next.failCwd]);
      } else {
        const joined = joinConservativeCwd(ctx.workspaceRoot, [successCwd, failCwd]);
        ctx.currentCwd = joined;
        const next = visitPipelineWithOutcome(ctx, nextPipeline);
        successCwd = next.successCwd;
        failCwd = next.failCwd;
      }
    }

    lastSuccessCwd = successCwd;
    lastFailCwd = failCwd;
    possibleFailCwds.push(failCwd);
    ctx.currentCwd = stmt.operators.length === 0
      ? successCwd
      : joinConservativeCwd(ctx.workspaceRoot, [successCwd, failCwd]);
  }

  return {
    successCwd: lastSuccessCwd,
    failCwd: joinConservativeCwd(ctx.workspaceRoot, [...possibleFailCwds, lastFailCwd]),
  };
}

/**
 * 循环类控制流（`for` / `((;;))` / `while` / `until`）的保守不动点遍历：
 * 若第 1 轮改变了 `currentCwd`、`homeReassigned` 或新增了用户函数，则再跑一轮条件与循环体
 * （目录变更时先拓宽至活动根深度 0），捕获第 2+ 轮的 `..` 逃逸、延迟 `HOME` 改写与延迟函数遮蔽。
 */
function visitLoopWithFixpoint(ctx: ClassifierContext, runIteration: () => void): void {
  const outerCwd = ctx.currentCwd;
  const prevHomeReassigned = ctx.homeReassigned;
  const prevCdpathAssigned = ctx.cdpathAssigned;
  const prevFnCount = ctx.definedFunctions.size;
  runIteration();
  const cwdChanged = ctx.currentCwd !== outerCwd;
  const stateChanged =
    ctx.homeReassigned !== prevHomeReassigned
    || ctx.cdpathAssigned !== prevCdpathAssigned
    || ctx.definedFunctions.size !== prevFnCount;
  if (cwdChanged || stateChanged) {
    if (cwdChanged) {
      const keepTmp = isWithinPath(outerCwd, TMP_ROOT) && isWithinPath(ctx.currentCwd, TMP_ROOT);
      ctx.currentCwd = keepTmp ? TMP_ROOT : ctx.workspaceRoot;
    }
    const secondPassStartCwd = ctx.currentCwd;
    runIteration();
    if (cwdChanged || ctx.currentCwd !== secondPassStartCwd) {
      const stillTmp =
        isWithinPath(outerCwd, TMP_ROOT)
        && isWithinPath(secondPassStartCwd, TMP_ROOT)
        && isWithinPath(ctx.currentCwd, TMP_ROOT);
      ctx.currentCwd = stillTmp ? TMP_ROOT : ctx.workspaceRoot;
    }
  }
}

function visitPipeline(ctx: ClassifierContext, pipeline: PipelineNode): void {
  const isMultiStage = pipeline.commands.length > 1;
  const savedCwd = ctx.currentCwd;
  for (const cmd of pipeline.commands) {
    visitCommand(ctx, cmd);
    if (isMultiStage) {
      // 管道各阶段处于子进程语义，阶段内 `cd` 不应影响后续阶段
      ctx.currentCwd = savedCwd;
    }
  }
}

function visitCommand(ctx: ClassifierContext, cmd: CommandNode): void {
  switch (cmd.type) {
    case 'SimpleCommand': {
      const staticCmdName = cmd.name ? getSingleStaticValue(evaluateWord(cmd.name)) : undefined;
      const canonicalCmdName = staticCmdName ? normalizeCommandName(staticCmdName).canonical : undefined;
      inspectAssignments(ctx, cmd.assignments, canonicalCmdName);
      inspectRedirections(ctx, cmd.redirections);
      if (cmd.name) inspectWordExpansions(ctx, cmd.name);
      for (const arg of cmd.args) inspectWordExpansions(ctx, arg);
      if (cmd.name) {
        classifySimpleCommandParts(ctx, cmd.name, cmd.args);
      }
      return;
    }
    case 'If': {
      inspectRedirections(ctx, cmd.redirections);
      let condEntryCwd = ctx.currentCwd;
      const possibleEndCwds: string[] = [];
      for (const clause of cmd.clauses) {
        ctx.currentCwd = condEntryCwd;
        const condResult = visitStatements(ctx, clause.condition);
        ctx.currentCwd = condResult.successCwd;
        visitStatements(ctx, clause.body);
        possibleEndCwds.push(ctx.currentCwd);
        // 条件失败后进入下一条 `elif` 或 `else`：沿用条件分支的保守失败目录
        condEntryCwd = condResult.failCwd;
      }
      if (cmd.elseBody) {
        ctx.currentCwd = condEntryCwd;
        visitStatements(ctx, cmd.elseBody);
        possibleEndCwds.push(ctx.currentCwd);
      } else {
        possibleEndCwds.push(condEntryCwd);
      }
      ctx.currentCwd = joinConservativeCwd(ctx.workspaceRoot, possibleEndCwds);
      return;
    }
    case 'For': {
      inspectRedirections(ctx, cmd.redirections);
      const varBase = cmd.variable.split('[')[0];
      const assignsHome = varBase === 'HOME';
      const assignsCdpath = varBase === 'CDPATH';
      const assignsControlVar = isProtectedControlEnvVar(varBase);
      const assignsEnvPath = varBase === 'BASH_ENV' || varBase === 'ENV';
      if (cmd.words) {
        for (const word of cmd.words) {
          inspectWordExpansions(ctx, word);
          const lit = collectWordLiteralText(word);
          recordTaintedLiteral(ctx, lit, 'var');
          const ev = evaluateWord(word);
          if (assignsHome || assignsEnvPath) {
            checkEvaluatedPath(ctx, ev);
          } else if (assignsCdpath) {
            checkCdpathValue(ctx, ev);
          } else {
            checkForWordPathHazard(ctx, ev);
          }
        }
      }
      if (assignsHome) {
        ctx.homeReassigned = true;
      }
      if (assignsCdpath) {
        ctx.cdpathAssigned = true;
      }
      if (assignsControlVar) {
        escalate(ctx, 'destructiveOrDynamic');
      }
      visitLoopWithFixpoint(ctx, () => {
        visitStatements(ctx, cmd.body);
      });
      return;
    }
    case 'CStyleFor': {
      inspectRedirections(ctx, cmd.redirections);
      ctx.hasArithmeticEval = true;
      if (cmd.init) inspectArithmeticExpression(ctx, cmd.init);
      if (cmd.condition) inspectArithmeticExpression(ctx, cmd.condition);
      if (cmd.update) inspectArithmeticExpression(ctx, cmd.update);
      visitLoopWithFixpoint(ctx, () => {
        visitStatements(ctx, cmd.body);
      });
      return;
    }
    case 'While': {
      inspectRedirections(ctx, cmd.redirections);
      visitLoopWithFixpoint(ctx, () => {
        const condResult = visitStatements(ctx, cmd.condition);
        ctx.currentCwd = condResult.successCwd;
        visitStatements(ctx, cmd.body);
        ctx.currentCwd = joinConservativeCwd(ctx.workspaceRoot, [condResult.failCwd, ctx.currentCwd]);
      });
      return;
    }
    case 'Until': {
      inspectRedirections(ctx, cmd.redirections);
      visitLoopWithFixpoint(ctx, () => {
        const condResult = visitStatements(ctx, cmd.condition);
        // `until` 在条件失败时进入循环体，在条件成功时退出循环
        ctx.currentCwd = condResult.failCwd;
        visitStatements(ctx, cmd.body);
        ctx.currentCwd = joinConservativeCwd(ctx.workspaceRoot, [condResult.successCwd, ctx.currentCwd]);
      });
      return;
    }
    case 'Case': {
      inspectRedirections(ctx, cmd.redirections);
      inspectWordExpansions(ctx, cmd.word);
      const outerCwd = ctx.currentCwd;
      const possibleEndCwds: string[] = [outerCwd];
      let directFallthroughCwd: string | undefined;
      const continueMatchCwds: string[] = [];
      for (const item of cmd.items) {
        for (const pattern of item.patterns) inspectWordExpansions(ctx, pattern);
        const entryCandidates = [outerCwd, ...continueMatchCwds];
        if (directFallthroughCwd !== undefined) {
          entryCandidates.push(directFallthroughCwd);
        }
        ctx.currentCwd = joinConservativeCwd(ctx.workspaceRoot, entryCandidates);
        visitStatements(ctx, item.body);
        const armExitCwd = ctx.currentCwd;
        possibleEndCwds.push(armExitCwd);
        if (item.terminator === ';&') {
          directFallthroughCwd = armExitCwd;
        } else if (item.terminator === ';;&') {
          directFallthroughCwd = undefined;
          continueMatchCwds.push(armExitCwd);
        } else {
          directFallthroughCwd = undefined;
        }
      }
      ctx.currentCwd = joinConservativeCwd(ctx.workspaceRoot, possibleEndCwds);
      return;
    }
    case 'Subshell': {
      inspectRedirections(ctx, cmd.redirections);
      const outerCwd = ctx.currentCwd;
      visitStatements(ctx, cmd.body);
      ctx.currentCwd = outerCwd;
      return;
    }
    case 'Group': {
      inspectRedirections(ctx, cmd.redirections);
      visitStatements(ctx, cmd.body);
      return;
    }
    case 'ArithmeticCommand': {
      inspectRedirections(ctx, cmd.redirections);
      ctx.hasArithmeticEval = true;
      inspectArithmeticExpression(ctx, cmd.expression);
      return;
    }
    case 'ConditionalCommand': {
      inspectRedirections(ctx, cmd.redirections);
      inspectConditionalExpr(ctx, cmd.expression);
      return;
    }
    case 'FunctionDef': {
      const fn: FunctionDefNode = cmd;
      ctx.definedFunctions.set(fn.name, fn);
      inspectRedirections(ctx, fn.redirections);
      const outerCwd = ctx.currentCwd;
      visitCommand(ctx, fn.body);
      ctx.currentCwd = outerCwd;
      return;
    }
    default:
      assertNever(cmd);
  }
}

function visitScript(ctx: ClassifierContext, script: ScriptNode): void {
  visitStatements(ctx, script.statements);
}

/**
 * 对待执行的虚拟 Shell 命令进行零执行静态风险分类。
 *
 * 规则：
 * - 解析失败或遇到无法静态证明安全的结构时保守升级至 `destructiveOrDynamic`（绝不降级）；
 * - 静态触碰 `~/.cebian/*`、跨会话目录、`..` 越界、`rm -rf /`、禁用网络命令（`curl`/`wget`）直接判 `blocked`；
 * - 开启 `strictReadOnly` 时，任何非 `readonly` 结果均升级为 `blocked`。
 */
function classifyShellCommand(
  command: string,
  options: ClassifyShellCommandOptions,
): ShellClassification {
  if (!isValidSessionId(options.sessionId)) {
    throw new Error(`Invalid sessionId for classifyShellCommand: ${options.sessionId}`);
  }
  if (typeof command !== 'string' || command.includes('\0')) {
    return { level: 'blocked', reason: 'Shell command contains invalid NUL byte.' };
  }

  const globalScope = options.scope === 'global';
  const sessionRoot = workspaceRootForSession(options.sessionId);
  const workspaceRoot = globalScope ? '/' : sessionRoot;
  const cwdCheck = globalScope
    ? validateGlobalInitialCwd(sessionRoot, options.cwd)
    : validateInitialCwd(options.sessionId, workspaceRoot, options.cwd);
  if (!cwdCheck.ok) {
    return { level: 'blocked', reason: cwdCheck.reason };
  }

  let ast: ScriptNode;
  try {
    ast = parseShellAst(command).ast;
  } catch {
    return applyStrictReadOnly({ level: 'destructiveOrDynamic' }, options.strictReadOnly);
  }

  const ctx: ClassifierContext = {
    sessionId: options.sessionId,
    workspaceRoot,
    globalScope,
    usesNetwork: false,
    currentCwd: cwdCheck.resolvedCwd,
    depth: 0,
    level: 'readonly',
    hasArithmeticEval: false,
    homeReassigned: false,
    cdpathAssigned: false,
    definedFunctions: new Map<string, FunctionDefNode>(),
    fnCallStack: new Set<string>(),
    taintedArithLiterals: [],
    taintedOutputLiterals: [],
    hasTaintedDollarLiteral: false,
    hasTaintedLParenLiteral: false,
    hasOutputDollarLiteral: false,
    hasOutputLParenLiteral: false,
    hasDynamicStringConcat: false,
    hasOutputCapture: false,
    hasPrintfVarEscape: false,
    hasOutputEscape: false,
  };

  visitScript(ctx, ast);

  // 若脚本同时存在含 `$(` / `` ` `` 的潜在受污染字面量（或数值转义 / `$`+`(` 分段拼接）与算术求值，
  // 保守升级为 `destructiveOrDynamic` 并对嵌藏命令做嵌套越界检测。
  if (ctx.hasArithmeticEval) {
    const allTainted = [...ctx.taintedArithLiterals];
    if (ctx.hasOutputCapture) {
      allTainted.push(...ctx.taintedOutputLiterals);
    }
    if (allTainted.length > 0) {
      escalate(ctx, 'destructiveOrDynamic');
      for (const tainted of allTainted) {
        inspectEmbeddedArithText(ctx, tainted);
      }
    }
    const hasSplitDollarAndParen =
      ctx.hasDynamicStringConcat
      && (ctx.hasTaintedDollarLiteral || (ctx.hasOutputCapture && ctx.hasOutputDollarLiteral))
      && (ctx.hasTaintedLParenLiteral || (ctx.hasOutputCapture && ctx.hasOutputLParenLiteral));
    if (
      ctx.hasPrintfVarEscape
      || (ctx.hasOutputCapture && ctx.hasOutputEscape)
      || hasSplitDollarAndParen
    ) {
      escalate(ctx, 'destructiveOrDynamic');
    }
  }

  const result: ShellClassification = ctx.level === 'blocked'
    ? { level: 'blocked', reason: ctx.reason ?? 'Command is blocked by virtual shell security policy.' }
    : { level: ctx.level, ...(ctx.usesNetwork ? { network: true } : {}) };

  return applyStrictReadOnly(result, options.strictReadOnly);
}

export { classifyShellCommand };
export type { ClassifyShellCommandOptions, ShellClassification };
