// 虚拟 Shell 工作区终端的跨上下文共享协议与启动 URL 工具（纯模块，零 just-bash / VFS / Chrome 运行时依赖）。
//
// 由 background（`entrypoints/background/shell-terminal.ts`）、VFS 文件管理器（`entrypoints/vfs/`）
// 与聊天终端卡片（`components/chat/ShellToolCard.tsx`）三方共用，确保 `just-bash` 严格留在 background 中。

import {
  WORKSPACES_ROOT,
  resolveSessionWorkspacePath,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import { fileOutputHash } from '@/lib/tools/file-output';
import { isValidSessionId } from '@/lib/utils';
import type { ShellFileChange } from './types';

const SHELL_TERMINAL_MSG_KIND = 'cebian:shell-terminal' as const;

/**
 * 不属于任何对话的「独立终端」使用的保留会话 ID（在文件管理器非对话目录打开终端时使用）。
 * 永远不会对应真实对话；终端始终以全局作用域执行，并从文件管理器当前目录开始。
 */
const GLOBAL_TERMINAL_SESSION_ID = '00000000-0000-4000-8000-000000000000';

/** VFS 终端抽屉读取的会话沙箱当前状态。 */
interface ShellTerminalState {
  enabled: boolean;
  strictReadOnly: boolean;
  workspaceRoot: string;
  cwd: string;
  /** 相对于 `workspaceRoot` 的子目录路径；位于工作区根时为空串 `''`。 */
  relativeCwd: string;
  /** 当前持久化保留的用户导出环境变量名列表（按字典序升序）。 */
  envKeys: string[];
}

/** VFS 终端单次命令执行完成后的结构化结果。 */
interface ShellTerminalExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  cwd: string;
  relativeCwd: string;
  truncated: boolean;
  spillPath?: string;
  outputFilePath?: string;
  changedFiles?: ShellFileChange[];
  /** 本次执行是否触发过持久化工作区写入（含 `.shell-outputs` 等未计入撤销清单的改动），用于驱动 VFS 视图刷新。 */
  mutated?: boolean;
  securityBlocked?: boolean;
}

type ShellTerminalRequest =
  | {
    kind: typeof SHELL_TERMINAL_MSG_KIND;
    action: 'state';
    sessionId: string;
  }
  | {
    kind: typeof SHELL_TERMINAL_MSG_KIND;
    action: 'exec';
    sessionId: string;
    requestId: string;
    command: string;
    cwd?: string;
  }
  | {
    kind: typeof SHELL_TERMINAL_MSG_KIND;
    action: 'cancel';
    requestId: string;
  }
  | {
    kind: typeof SHELL_TERMINAL_MSG_KIND;
    action: 'reset';
    sessionId: string;
  };

interface ShellTerminalErrorResponse {
  ok: false;
  error: string;
  securityBlocked?: boolean;
  disabled?: boolean;
  /** 后台明确因用户取消或会话销毁/重置而中止命令，前端据此展示取消态而非文案猜词。 */
  cancelled?: boolean;
  /** 命令在失败/取消前若已对持久化工作区产生部分写入，置为 `true` 以触发 VFS 视图刷新。 */
  mutated?: boolean;
}

type ShellTerminalStateResponse =
  | { ok: true; state: ShellTerminalState }
  | ShellTerminalErrorResponse;

type ShellTerminalExecResponse =
  | { ok: true; result: ShellTerminalExecResult }
  | ShellTerminalErrorResponse;

type ShellTerminalCancelResponse =
  | { ok: true }
  | ShellTerminalErrorResponse;

type ShellTerminalResetResponse =
  | { ok: true; state: ShellTerminalState }
  | ShellTerminalErrorResponse;

type ShellTerminalResponse =
  | ShellTerminalStateResponse
  | ShellTerminalExecResponse
  | ShellTerminalCancelResponse
  | ShellTerminalResetResponse;

interface TerminalLaunchParams {
  openTerminal: boolean;
  command?: string;
  cwd?: string;
}

interface BuildVfsTerminalUrlOptions {
  /** VFS 页面基础 URL（默认 `/vfs.html`，扩展 UI 通常传入 `browser.runtime.getURL('/vfs.html')`）。 */
  baseUrl?: string;
  /** 可选预填命令（仅填入输入框、不自动执行）。 */
  command?: string;
  /** 可选目标子目录（相对或工作区内绝对路径；越界或非法时安全回退至工作区根）。 */
  cwd?: string;
}

/** 粗粒度消息路由守卫：命中 `kind === SHELL_TERMINAL_MSG_KIND` 即归本处理器响应，再做细粒度字段校验。 */
function isShellTerminalMessage(
  msg: unknown,
): msg is { kind: typeof SHELL_TERMINAL_MSG_KIND; action?: unknown; [key: string]: unknown } {
  return (
    typeof msg === 'object'
    && msg !== null
    && !Array.isArray(msg)
    && (msg as { kind?: unknown }).kind === SHELL_TERMINAL_MSG_KIND
  );
}

/** 从 VFS 页面查询串解析终端启动参数（`?terminal=1&cmd=...&cwd=...`）。 */
function readTerminalLaunchParams(search: string): TerminalLaunchParams {
  if (typeof search !== 'string' || search.length === 0) {
    return { openTerminal: false };
  }
  const params = new URLSearchParams(search);
  const flag = params.get('terminal');
  if (flag !== '1' && flag !== 'true') {
    return { openTerminal: false };
  }
  const rawCommand = params.get('cmd');
  const command = rawCommand !== null
    && rawCommand.trim().length > 0
    && !rawCommand.includes('\0')
    && rawCommand.isWellFormed()
    ? rawCommand
    : undefined;
  const rawCwd = params.get('cwd');
  const cwd = rawCwd !== null
    && rawCwd.trim().length > 0
    && !rawCwd.includes('\0')
    && rawCwd.isWellFormed()
    ? rawCwd.trim()
    : undefined;

  return {
    openTerminal: true,
    ...(command !== undefined ? { command } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

/** 从 `/workspaces/<valid-session-id>[/...]` 路径提取会话 UUID。 */
function extractWorkspaceSessionId(workspacePath: string): string | null {
  if (typeof workspacePath !== 'string' || !workspacePath.startsWith(`${WORKSPACES_ROOT}/`)) {
    return null;
  }
  const rest = workspacePath.slice(WORKSPACES_ROOT.length + 1);
  const firstSegment = rest.split('/')[0];
  return isValidSessionId(firstSegment) ? firstSegment : null;
}

/** 编码查询参数值（额外转义 `'` 为 `%27`，避免 HTML 属性序列化出现 `&#x27;`）。 */
function encodeQueryValue(value: string): string {
  return encodeURIComponent(value).replace(/'/g, '%27');
}

/**
 * 构造跳转到 VFS 工作区终端抽屉的完整 URL（单一事实源，供聊天卡片与 VFS 内部共用）。
 *
 * 严格约束目标路径位于 `/workspaces/<sessionId>` 之内：
 * - `workspacePath` 本身非法或越界时返回 `undefined`；
 * - 可选 `options.cwd` 若越界、指向其他会话或含非法字符，则安全回退至工作区根。
 */
function buildVfsTerminalUrl(
  workspacePath: string,
  options: BuildVfsTerminalUrlOptions = {},
): string | undefined {
  if (typeof workspacePath !== 'string' || !workspacePath.isWellFormed()) return undefined;
  const sessionId = extractWorkspaceSessionId(workspacePath);
  if (!sessionId) return undefined;

  const workspaceRoot = workspaceRootForSession(sessionId);
  let baseTargetPath: string;
  try {
    baseTargetPath = resolveSessionWorkspacePath(sessionId, workspacePath);
  } catch {
    return undefined;
  }

  let targetPath = baseTargetPath;
  if (typeof options.cwd === 'string' && options.cwd.trim().length > 0) {
    const trimmedCwd = options.cwd.trim();
    if (!trimmedCwd.isWellFormed()) {
      targetPath = workspaceRoot;
    } else {
      try {
        targetPath = resolveSessionWorkspacePath(sessionId, trimmedCwd, baseTargetPath);
      } catch {
        targetPath = workspaceRoot;
      }
    }
  }
  if (!targetPath.isWellFormed()) {
    targetPath = workspaceRoot;
  }

  const queryParts: string[] = ['terminal=1'];
  if (
    typeof options.command === 'string'
    && options.command.trim().length > 0
    && !options.command.includes('\0')
    && options.command.isWellFormed()
  ) {
    queryParts.push(`cmd=${encodeQueryValue(options.command)}`);
  }
  if (targetPath !== workspaceRoot && targetPath.startsWith(`${workspaceRoot}/`)) {
    const relativeCwd = targetPath.slice(workspaceRoot.length + 1);
    if (relativeCwd.length > 0) {
      queryParts.push(`cwd=${encodeQueryValue(relativeCwd)}`);
    }
  }

  const baseUrl = options.baseUrl ?? '/vfs.html';
  return `${baseUrl}?${queryParts.join('&')}${fileOutputHash(targetPath)}`;
}

// ─── 公开 API ───

export {
  GLOBAL_TERMINAL_SESSION_ID,
  SHELL_TERMINAL_MSG_KIND,
  buildVfsTerminalUrl,
  isShellTerminalMessage,
  readTerminalLaunchParams,
};
export type {
  BuildVfsTerminalUrlOptions,
  ShellTerminalCancelResponse,
  ShellTerminalErrorResponse,
  ShellTerminalExecResponse,
  ShellTerminalExecResult,
  ShellTerminalRequest,
  ShellTerminalResetResponse,
  ShellTerminalResponse,
  ShellTerminalState,
  ShellTerminalStateResponse,
  TerminalLaunchParams,
};
