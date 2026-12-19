// 离线虚拟 Shell 工具（`run_shell`）：
// 将静态风险分类、三档审批门禁（`ToolGate`）与 `SessionShellRunner` 绑定为会话级工具实例，
// 确保审批通过的命令、工作目录与运行期读写模式强绑定到 `toolCallId` 并一次性消费。

import { Type, type Static } from 'typebox';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { approvalLabel, approvalOrigin, sanitizeApprovalCode, type ApprovalAction } from '@/lib/agent/approval-policy';
import type { ToolGate } from '@/lib/agent/tool-permissions';
import { t } from '@/lib/i18n';
import { resolveVirtualShellSettings, virtualShellSettings } from '@/lib/persistence/storage';
import { normalizePath, resolveSessionWorkspacePath, workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { classifyShellCommand } from '@/lib/shell/classifier';
import {
  DEFAULT_SHELL_TIMEOUT_MS,
  MAX_SHELL_COMMAND_BYTES,
  MAX_SHELL_TIMEOUT_MS,
  createSessionShellRunner,
  type SessionShellRunner,
  type ShellRunResult,
} from '@/lib/shell/runner';
import type {
  RunShellDetails,
  ShellAccessMode,
  ShellDocumentExtractor,
  ShellFsScope,
  ShellRiskLevel,
  ShellUndoOptions,
  ShellUndoResult,
} from '@/lib/shell/types';
import { assertNever, isValidSessionId } from '@/lib/utils';
import { TOOL_RUN_SHELL } from './names';

const MIN_SHELL_TIMEOUT_MS = 1_000;

const parameters = Type.Object({
  command: Type.String({
    minLength: 1,
    maxLength: MAX_SHELL_COMMAND_BYTES,
    description:
      'Shell command or pipeline to execute inside this conversation\'s virtual workspace ' +
      '(supports pipes, redirections, grep, rg, jq, awk, sed, diff, sort, uniq, find, wc, cut, tr, head, tail, gzip, ' +
      'plus Cebian built-ins: office2txt <file>, pdf2txt [-p|--pages <range>] <file>, and emit <file>; curl/wget can reach the network after approval). ' +
      'Directory changes via cd and exported variables (export) persist across consecutive calls in this session.',
  }),
  cwd: Type.Optional(Type.String({
    description:
      'Optional working directory inside this conversation\'s workspace (relative path such as "reports" or absolute /workspaces/<sessionId>/... path). ' +
      'When omitted, continues from the session\'s current persisted working directory (initially the workspace root).',
  })),
  timeoutMs: Type.Optional(Type.Integer({
    minimum: MIN_SHELL_TIMEOUT_MS,
    maximum: MAX_SHELL_TIMEOUT_MS,
    description:
      `Optional execution timeout in milliseconds (${MIN_SHELL_TIMEOUT_MS}–${MAX_SHELL_TIMEOUT_MS}, default ${DEFAULT_SHELL_TIMEOUT_MS}).`,
  })),
});

type RunShellInput = Static<typeof parameters>;

interface CreateSessionRunShellOptions {
  /** 可选只读文档提取边界（默认使用生产实现，单元测试可注入轻量替身）。 */
  documentExtractor?: ShellDocumentExtractor;
}

interface PreparedShellApproval {
  command: string;
  resolvedCwd: string;
  mode: ShellAccessMode;
  scope: ShellFsScope;
  network: boolean;
  timeoutMs?: number;
  signature: string;
  generation: number;
  approved: boolean;
  removeAbortListener?: () => void;
}

type PreparedClassification =
  | { kind: 'blocked'; reason: string }
  | {
    kind: 'ready';
    level: Exclude<ShellRiskLevel, 'blocked'>;
    input: RunShellInput;
    resolvedCwd: string;
    mode: ShellAccessMode;
    scope: ShellFsScope;
    network: boolean;
  };

const textEncoder = new TextEncoder();

function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function validateInput(args: unknown): RunShellInput {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('run_shell arguments must be an object.');
  }
  const raw = args as Record<string, unknown>;
  if (typeof raw.command !== 'string' || raw.command.trim().length === 0) {
    throw new Error('Shell command must be a non-empty string.');
  }
  if (raw.command.includes('\0')) {
    throw new Error('Shell command contains an invalid NUL byte.');
  }
  const commandBytes = textEncoder.encode(raw.command).byteLength;
  if (commandBytes > MAX_SHELL_COMMAND_BYTES) {
    throw new Error(
      `Shell command exceeds maximum length (${commandBytes} bytes > ${MAX_SHELL_COMMAND_BYTES} bytes).`,
    );
  }
  if (raw.cwd !== undefined && typeof raw.cwd !== 'string') {
    throw new Error('Shell cwd must be a string.');
  }
  if (raw.timeoutMs !== undefined) {
    if (
      typeof raw.timeoutMs !== 'number'
      || !Number.isInteger(raw.timeoutMs)
      || raw.timeoutMs < MIN_SHELL_TIMEOUT_MS
      || raw.timeoutMs > MAX_SHELL_TIMEOUT_MS
    ) {
      throw new Error(
        `Shell timeoutMs must be an integer between ${MIN_SHELL_TIMEOUT_MS} and ${MAX_SHELL_TIMEOUT_MS}.`,
      );
    }
  }
  return {
    command: raw.command,
    ...(raw.cwd !== undefined ? { cwd: raw.cwd } : {}),
    ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs } : {}),
  };
}

function riskPermission(level: Exclude<ShellRiskLevel, 'blocked'>): string {
  switch (level) {
    case 'readonly':
      return 'shell.readonly';
    case 'workspaceWrite':
      return 'shell.write';
    case 'destructiveOrDynamic':
      return 'shell.destructive';
    default:
      return assertNever(level);
  }
}

function modeForRisk(level: Exclude<ShellRiskLevel, 'blocked'>): ShellAccessMode {
  return level === 'readonly' ? 'readonly' : 'readwrite';
}

function approvalTitle(level: Exclude<ShellRiskLevel, 'blocked'>, resolvedCwd: string): string {
  const cwdLabel = approvalLabel(resolvedCwd);
  switch (level) {
    case 'readonly':
      return `Run read-only shell command in ${cwdLabel}`;
    case 'workspaceWrite':
      return `Run workspace write shell command in ${cwdLabel}`;
    case 'destructiveOrDynamic':
      return `Run destructive or dynamic shell command in ${cwdLabel}`;
    default:
      return assertNever(level);
  }
}

/** 全局作用域的执行目录：绝对 / `~` 路径指向任意 VFS 目录，相对路径基于会话工作区。 */
function resolveGlobalShellCwd(sessionId: string, cwd: string): string {
  const abs = cwd.startsWith('/') || cwd === '~' || cwd.startsWith('~/');
  return normalizePath(abs ? cwd : `${workspaceRootForSession(sessionId)}/${cwd}`);
}

/** 提取联网命令中出现的网站（origin），供「总是允许」按网站复用；无法识别时返回空数组。 */
function commandOrigins(command: string): string[] {
  const origins = new Set<string>();
  for (const match of command.matchAll(/https?:\/\/[^\s'"`|;&<>()]+/giu)) {
    origins.add(approvalOrigin(match[0]));
  }
  return [...origins].sort();
}

function formatShellToolOutput(result: ShellRunResult): string {
  const lines: string[] = [
    `Exit code: ${result.exitCode}`,
    `Working directory: ${result.details.cwd}`,
    `Duration: ${result.durationMs}ms`,
  ];
  if (result.truncated && result.spillPath) {
    lines.push(`Full output saved to: ${result.spillPath}`);
  }
  if (result.outputFilePath) {
    lines.push(`Output file: ${result.outputFilePath}`);
  }
  if (result.stdout) {
    lines.push('', 'STDOUT:', result.stdout);
  }
  if (result.stderr) {
    lines.push('', 'STDERR:', result.stderr);
  }
  if (!result.stdout && !result.stderr) {
    lines.push('', '(no output)');
  }
  return lines.join('\n');
}

/**
 * 创建会话级 `run_shell` 工具及其审批门禁。
 *
 * 延迟初始化底层 `SessionShellRunner`：未实际调用 `run_shell` 的会话零内存开销；
 * 一旦执行，共享当前会话的内存 `/tmp`、持久化 `cwd` 与 `export` 环境变量，并在 `reset()` / `dispose()` 时安全清空与回收。
 */
function createSessionRunShell(sessionId = '', options: CreateSessionRunShellOptions = {}) {
  const approvals = new Map<string, PreparedShellApproval>();
  let runner: SessionShellRunner | undefined;
  let disposed = false;
  let generation = 0;

  async function assertSettingsAllowApproval(
    approval: PreparedShellApproval,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (disposed) {
      throw new Error('Shell session has been disposed.');
    }
    if (generation !== approval.generation) {
      throw new Error('Shell session was reset during approval.');
    }
    const settings = resolveVirtualShellSettings(await virtualShellSettings.getValue());
    signal?.throwIfAborted();
    if (disposed) {
      throw new Error('Shell session has been disposed.');
    }
    if (generation !== approval.generation) {
      throw new Error('Shell session was reset during approval.');
    }
    if (!settings.enabled) {
      throw new Error('Virtual shell sandbox is disabled in Settings.');
    }
    if (settings.strictReadOnly && approval.mode !== 'readonly') {
      throw new Error('Virtual shell is in strict read-only mode. Write and destructive commands are blocked.');
    }
  }

  function getRunner(): SessionShellRunner {
    if (disposed) {
      throw new Error('Shell session has been disposed.');
    }
    runner ??= createSessionShellRunner(sessionId, {
      ...(options.documentExtractor ? { documentExtractor: options.documentExtractor } : {}),
    });
    return runner;
  }

  function discard(toolCallId: string): void {
    approvals.get(toolCallId)?.removeAbortListener?.();
    approvals.delete(toolCallId);
  }

  function clearApprovals(): void {
    for (const toolCallId of [...approvals.keys()]) {
      discard(toolCallId);
    }
  }

  async function prepareAndClassify(
    args: unknown,
    toolCallId: string,
    signal?: AbortSignal,
  ): Promise<PreparedClassification> {
    discard(toolCallId);
    signal?.throwIfAborted();
    if (disposed) {
      throw new Error('Shell session has been disposed.');
    }
    if (!isValidSessionId(sessionId)) {
      throw new Error('Virtual shell requires a valid session workspace.');
    }
    const input = validateInput(args);
    const signature = JSON.stringify(args);
    const capturedGen = generation;
    const settings = resolveVirtualShellSettings(await virtualShellSettings.getValue());
    signal?.throwIfAborted();
    if (disposed) {
      throw new Error('Shell session has been disposed.');
    }
    if (generation !== capturedGen) {
      throw new Error('Shell session was reset during approval.');
    }
    if (!settings.enabled) {
      return { kind: 'blocked', reason: 'Virtual shell sandbox is disabled in Settings.' };
    }

    // 省略 `cwd` 时先从执行器获取经校验的持久化 `cwd`，保证静态分类、审批标题、执行目录与回传 `details.cwd` 四处完全一致。
    const hasExplicitCwd = input.cwd !== undefined && input.cwd !== '';
    const effectiveCwd = hasExplicitCwd
      ? input.cwd!
      : (runner ? await runner.resolveCurrentCwd() : workspaceRootForSession(sessionId));
    signal?.throwIfAborted();
    if (disposed) {
      throw new Error('Shell session has been disposed.');
    }
    if (generation !== capturedGen) {
      throw new Error('Shell session was reset during approval.');
    }

    const classification = classifyShellCommand(input.command, {
      sessionId,
      cwd: effectiveCwd,
      strictReadOnly: settings.strictReadOnly,
    });
    let scope: ShellFsScope = 'workspace';
    let finalClassification = classification;
    if (classification.level === 'blocked') {
      // 越出当前工作区时按全局作用域复判：可读写整个 VFS（须人工审批），
      // 联网命令、非法路径、删除 / 改名系统初始目录等在全局作用域下仍被阻断。
      const global = classifyShellCommand(input.command, {
        sessionId,
        cwd: effectiveCwd,
        strictReadOnly: settings.strictReadOnly,
        scope: 'global',
      });
      // 全局复判仍阻断时，其原因（联网、删除系统目录等）比「越出工作区」更准确，直接采用。
      scope = global.level === 'blocked' ? 'workspace' : 'global';
      finalClassification = global;
    }
    if (finalClassification.level === 'blocked') {
      return {
        kind: 'blocked',
        reason: finalClassification.reason ?? 'Shell command is blocked by virtual shell security policy.',
      };
    }

    const resolvedCwd = scope === 'global'
      ? resolveGlobalShellCwd(sessionId, effectiveCwd)
      : resolveSessionWorkspacePath(sessionId, effectiveCwd);
    const mode = modeForRisk(finalClassification.level);
    const network = finalClassification.network === true;
    approvals.set(toolCallId, {
      command: input.command,
      resolvedCwd,
      mode,
      scope,
      network,
      timeoutMs: input.timeoutMs,
      signature,
      generation: capturedGen,
      approved: false,
    });

    return {
      kind: 'ready',
      level: finalClassification.level,
      input,
      resolvedCwd,
      mode,
      scope,
      network,
    };
  }

  const tool: AgentTool<typeof parameters, RunShellDetails> = {
    name: TOOL_RUN_SHELL,
    label: 'Run Shell',
    description:
      'Execute a Unix shell command or pipeline inside this conversation\'s virtual workspace (/workspaces/<sessionId>) ' +
      'with an ephemeral in-memory /tmp. Use it for fast multi-file search, log/JSON/CSV filtering, sorting, diffing, and batch text transforms ' +
      '(grep, rg, jq, awk, sed, diff, sort, uniq, find, wc, cut, tr, head, tail, gzip, etc.), plus Cebian built-ins: ' +
      'office2txt <file> (extract Office text into pipes), pdf2txt [-p|--pages <range>] <file> (extract workspace PDF text into pipes), ' +
      'and emit <file> (pin a workspace output file to the chat card for preview/download). ' +
      'Working directory (cd) and exported variables (export) persist across consecutive calls in this session unless explicit cwd is passed or reset. ' +
      'Network access is available only through curl/wget (each networked command needs user approval unless Full access is on). Paths outside this workspace (absolute VFS paths such as /uploads, ' +
      '/workspaces/<otherId> or ~/.cebian/skills, where ~ means /home/user for such commands) are allowed but always require user approval ' +
      'unless Full access is on; system directories themselves (/, /home, /home/user, ~/.cebian and its skills/prompts/memories, /workspaces, ' +
      '/uploads, /tmp and each /workspaces/<sessionId> root) can never be deleted, renamed or replaced, though files inside them can be created and edited. ' +
      'Prefer read-only pipelines when analyzing files. Non-zero exit codes (e.g. grep with 0 matches or diff with differences) return normally with exitCode/stdout/stderr; ' +
      'oversized output is automatically truncated and spilled to .shell-outputs/<toolCallId>.log inside the workspace.',
    parameters,
    async execute(toolCallId, input, signal): Promise<AgentToolResult<RunShellDetails>> {
      const approval = approvals.get(toolCallId);
      discard(toolCallId);
      signal?.throwIfAborted();
      if (disposed) {
        throw new Error('Shell session has been disposed.');
      }
      if (!approval?.approved || approval.signature !== JSON.stringify(input)) {
        throw new Error('This shell command has not been approved. Request permission again.');
      }

      // 执行前再次核验持久化设置，纵深防御 beforeToolCall 返回后到 execute 启动前的竞态窗口。
      await assertSettingsAllowApproval(approval, signal);

      const result = await getRunner().exec({
        command: approval.command,
        mode: approval.mode,
        scope: approval.scope,
        network: approval.network,
        cwd: approval.resolvedCwd,
        callId: toolCallId,
        timeoutMs: approval.timeoutMs,
        signal,
      });

      return {
        content: [{ type: 'text', text: formatShellToolOutput(result) }],
        details: result.details,
      };
    },
  };

  const gate = {
    toolName: TOOL_RUN_SHELL,
    sessionId,
    async classify(args, toolCallId, _messages, signal?: AbortSignal): Promise<ApprovalAction> {
      const prepared = await prepareAndClassify(args, toolCallId, signal);
      if (prepared.kind === 'blocked') {
        return { kind: 'blocked', reason: prepared.reason };
      }
      const sourceCode = sanitizeApprovalCode(prepared.input.command);
      const grantScope = [prepared.input.command, prepared.resolvedCwd, prepared.mode, prepared.scope, prepared.network] as const;
      // 统一审批类别（与文件工具一致），按最严格的一类处理：
      // 删除 / 无法预先看懂的命令 → 删除类；联网 → 联网类（按网站复用）；工作区外写 → 工作区外写入类；
      // 工作区内写 → 工作区写入类；只读（含读取工作区以外）→ 查看类，任何档位自动放行。
      if (prepared.level === 'destructiveOrDynamic') {
        return {
          kind: 'delete',
          title: approvalTitle('destructiveOrDynamic', prepared.resolvedCwd),
          permissions: ['shell.destructive'],
          sourceCode,
          grantScope,
        };
      }
      if (prepared.network) {
        return {
          kind: 'publicRequest',
          title: `Run networked shell command (curl/wget) in ${approvalLabel(prepared.resolvedCwd)}`,
          permissions: ['shell.network', ...(prepared.scope === 'global' ? ['shell.globalWrite'] : [])],
          sourceCode,
          grantScope,
          // 识别不出网站时不跨命令复用，避免一次授权覆盖任意网站。
          conversationScope: (() => {
            const origins = commandOrigins(prepared.input.command);
            return origins.length ? ['network', ...origins] : ['network', 'exact', prepared.input.command];
          })(),
        };
      }
      if (prepared.mode === 'readonly') {
        return {
          kind: 'ordinary',
          title: approvalTitle('readonly', prepared.resolvedCwd),
          permissions: [prepared.scope === 'global' ? 'shell.globalRead' : 'shell.readonly'],
          sourceCode,
          grantScope,
        };
      }
      if (prepared.scope === 'global') {
        return {
          kind: 'manual',
          title: `Run shell command that writes outside the workspace in ${approvalLabel(prepared.resolvedCwd)}`,
          permissions: ['shell.globalWrite'],
          sourceCode,
          grantScope,
          conversationScope: ['outside-write'],
        };
      }
      return {
        kind: 'workspaceEdit',
        title: approvalTitle('workspaceWrite', prepared.resolvedCwd),
        permissions: ['shell.write'],
        sourceCode,
        grantScope,
      };
    },
    async check(args, toolCallId) {
      const prepared = await prepareAndClassify(args, toolCallId);
      if (prepared.kind === 'blocked') {
        throw new Error(prepared.reason);
      }
      return {
        needsGrant: true,
        request: {
          title: t('chat.permission.runShell'),
          permissions: [prepared.network
            ? 'shell.network'
            : prepared.scope === 'global'
            ? (prepared.mode === 'readwrite' ? 'shell.globalWrite' : 'shell.globalRead')
            : riskPermission(prepared.level)],
          requestId: crypto.randomUUID(),
          sourceCode: sanitizeApprovalCode(prepared.input.command),
          allowAlways: false,
        },
      };
    },
    async revalidate(toolCallId, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (disposed) {
        throw new Error('Shell session has been disposed.');
      }
      const approval = approvals.get(toolCallId);
      if (!approval) {
        throw new Error('Shell command approval expired.');
      }
      await assertSettingsAllowApproval(approval, signal);
    },
    approveExecution(toolCallId, signal?: AbortSignal) {
      if (disposed) {
        throw new Error('Shell session has been disposed.');
      }
      const approval = approvals.get(toolCallId);
      if (!approval) {
        throw new Error('Shell command approval expired.');
      }
      if (signal?.aborted) {
        discard(toolCallId);
        throw createAbortError('Shell command approval aborted.');
      }
      approval.approved = true;
      if (signal) {
        const onAbort = () => discard(toolCallId);
        signal.addEventListener('abort', onAbort, { once: true });
        approval.removeAbortListener = () => signal.removeEventListener('abort', onAbort);
      }
    },
    discard,
  } satisfies ToolGate;

  async function undoCheckpoint(
    checkpointId: string,
    options?: ShellUndoOptions,
  ): Promise<ShellUndoResult> {
    if (disposed || !runner) {
      return { ok: false, reason: 'not_found' };
    }
    return runner.undoCheckpoint(checkpointId, options);
  }

  function getExistingRunner(): SessionShellRunner | null {
    return disposed ? null : (runner ?? null);
  }

  function adoptRunner(externalRunner: SessionShellRunner): boolean {
    if (disposed || runner || externalRunner.sessionId !== sessionId) {
      return false;
    }
    runner = externalRunner;
    return true;
  }

  function reset(): void {
    generation += 1;
    clearApprovals();
    if (!disposed) {
      runner?.reset();
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    generation += 1;
    clearApprovals();
    runner?.dispose();
    runner = undefined;
  }

  return {
    tool,
    gate,
    getRunner,
    getExistingRunner,
    adoptRunner,
    undoCheckpoint,
    reset,
    dispose,
  };
}

export { createSessionRunShell };
