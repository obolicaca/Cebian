// 浏览器内虚拟 Shell 引擎封装，统一收口 `just-bash/browser` 的实例化与语法解析边界。
//
// 硬约束：
// 1. 仅导入浏览器入口 `just-bash/browser`，绝不引入 Node 专属文件系统或 WASM 运行时；
// 2. 始终启用 `executionLimitProfile: 'hardened'` 防止死循环与资源耗尽；
// 3. 默认关闭联网；仅当执行器显式传入 `network: true`（经审批的 `curl` / `wget`）时经浏览器 `fetch` 开启；`python` 与 `javascript` 始终关闭；
// 4. 关闭浏览器端无效的全局补丁 `defenseInDepth`，避免跨实例配置冲突；
// 5. 在无 DOM 解析器的运行环境（如 Chrome MV3 Service Worker）自动剔除依赖 DOM 的 `html-to-markdown`。

import {
  Bash,
  getCommandNames,
  getNetworkCommandNames,
  type BashOptions,
  type CommandName,
  type CustomCommand,
  type IFileSystem,
  type InitialFiles,
} from 'just-bash/browser';
import { shellNetworkFetch } from './network-fetch';

type ShellExecutionLimits = NonNullable<BashOptions['executionLimits']>;
type ShellAst = ReturnType<Bash['transform']>['ast'];

interface ShellParsedScript {
  script: string;
  ast: ShellAst;
}

interface ShellEngineOptions {
  fs?: IFileSystem;
  files?: InitialFiles;
  cwd?: string;
  env?: Record<string, string>;
  executionLimits?: ShellExecutionLimits;
  customCommands?: CustomCommand[];
  sleep?: (ms: number) => Promise<void>;
  /** 是否为本次执行开启网络访问（注册 `curl` / `wget`），仅在用户审批或完全访问后由执行器开启。 */
  network?: boolean;
}

const DOM_ONLY_COMMANDS: ReadonlySet<string> = new Set(['html-to-markdown']);

let parserEngine: Bash | undefined;
let cachedDomCommands: readonly CommandName[] | undefined;
let cachedHeadlessCommands: readonly CommandName[] | undefined;

function supportsDomHtmlParser(): boolean {
  // turndown 浏览器构建依赖 window.DOMParser 或 document.implementation.createHTMLDocument；
  // Chrome MV3 Service Worker 不提供 DOM，直接调用会报 `document is not defined`。
  return (
    (typeof window !== 'undefined' && typeof window.DOMParser === 'function')
    || (typeof document !== 'undefined' && typeof document.implementation?.createHTMLDocument === 'function')
  );
}

function getParserEngine(): Bash {
  // 仅用于 `Bash.transform()` 的无状态语法解析：不注册命令、不挂载持久 VFS，
  // 复用单例以减少静态分类器高频解析时的初始化开销。
  if (!parserEngine) {
    parserEngine = new Bash({
      commands: [],
      executionLimitProfile: 'hardened',
      defenseInDepth: false,
      python: false,
      javascript: false,
      network: undefined,
      fetch: undefined,
    });
  }
  return parserEngine;
}

/**
 * 创建启用 `hardened` 资源上限的虚拟 Shell 实例。
 *
 * 默认离线；仅当调用方显式传入 `network: true`（命令经审批含 `curl` / `wget`）时开启网络。
 * `python` / `javascript` / 自定义 `fetch` 始终关闭。
 */
function createShellEngine(options: ShellEngineOptions = {}): Bash {
  const network = options.network === true;
  const baseCommands = supportsDomHtmlParser() ? undefined : [...getAvailableShellCommands()];
  const commands = baseCommands && network
    ? [...baseCommands, ...(getNetworkCommandNames() as unknown as CommandName[])]
    : baseCommands;
  return new Bash({
    fs: options.fs,
    files: options.files,
    cwd: options.cwd,
    env: options.env,
    commands,
    executionLimitProfile: 'hardened',
    executionLimits: options.executionLimits,
    customCommands: options.customCommands,
    sleep: options.sleep,
    defenseInDepth: false,
    python: false,
    javascript: false,
    network: undefined,
    fetch: network ? (shellNetworkFetch as unknown as BashOptions['fetch']) : undefined,
  });
}

/**
 * 复用 `just-bash` 官方解析器（`Bash.transform()`）将命令文本解析为 AST。
 * 遇到语法错误或超出源码长度上限时原样抛出异常，交由上层按高风险保守处理。
 */
function parseShellAst(command: string): ShellParsedScript {
  const { script, ast } = getParserEngine().transform(command);
  return { script, ast };
}

/** 返回当前运行环境下 `just-bash/browser` 实际可用的离线内置命令清单。 */
function getAvailableShellCommands(): readonly CommandName[] {
  if (supportsDomHtmlParser()) {
    if (!cachedDomCommands) {
      cachedDomCommands = Object.freeze([...(getCommandNames() as CommandName[])]);
    }
    return cachedDomCommands;
  }
  if (!cachedHeadlessCommands) {
    cachedHeadlessCommands = Object.freeze(
      (getCommandNames() as CommandName[]).filter((name) => !DOM_ONLY_COMMANDS.has(name)),
    );
  }
  return cachedHeadlessCommands;
}

export { createShellEngine, getAvailableShellCommands, parseShellAst };
export type { ShellAst, ShellEngineOptions, ShellExecutionLimits, ShellParsedScript };
