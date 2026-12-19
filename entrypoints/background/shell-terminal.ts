// VFS 工作区终端抽屉的 background IPC 处理器：
//
// 职责：
// 1. 严格把 `just-bash` 与 `SessionShellRunner` 隔离在 background 内，VFS 页面仅通过
//    `chrome.runtime.sendMessage` 收发 `lib/shell/terminal-protocol.ts` 契约消息；
// 2. 活跃 Chat 会话直接复用 `SessionManager` 持有的同一份 `SessionShellRunner`，保证聊天
//    `run_shell` 与 VFS 终端共享 `cwd`、`export` 环境变量、内存 `/tmp` 与写锁；
// 3. 未在 Chat 打开的历史会话使用有界 LRU + 空闲 TTL 独立 runner 池（默认上限 8 个、空闲
//    10 分钟自动回收），会话在 Chat 加载时无缝交接、会话删除时立即销毁并中止在途命令；
// 4. 校验扩展页发送者、会话 UUID、命令长度/NUL/工作区 `cwd` 边界，并始终强制遵守
//    `virtualShellSettings`（`enabled` 与 `strictReadOnly`）及 `ShellVfsAdapter` 硬锁。

import { isExtensionPageSender } from '@/lib/ipc/sender';
import { resolveVirtualShellSettings, virtualShellSettings } from '@/lib/persistence/storage';
import { hasForbiddenPathSegment, normalizePath, workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import {
  MAX_SHELL_COMMAND_BYTES,
  createSessionShellRunner,
  type SessionShellRunner,
} from '@/lib/shell/runner';
import {
  GLOBAL_TERMINAL_SESSION_ID,
  isShellTerminalMessage,
  type ShellTerminalResponse,
  type ShellTerminalState,
} from '@/lib/shell/terminal-protocol';
import type { ShellAccessMode, ShellSessionState } from '@/lib/shell/types';
import { isValidSessionId } from '@/lib/utils';
import { sessionManager } from './chat/session-manager';
import { acquireKeepAlive, releaseKeepAlive } from './lifecycle/keepalive';

const DEFAULT_MAX_STANDALONE_RUNNERS = 8;
const DEFAULT_STANDALONE_IDLE_TTL_MS = 10 * 60 * 1000;
const MAX_REQUEST_ID_LENGTH = 128;

const textEncoder = new TextEncoder();

interface StandaloneRunnerEntry {
  runner: SessionShellRunner;
  inFlightCount: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface InFlightTerminalRequest {
  sessionId: string;
  controller: AbortController;
}

interface ShellTerminalSessionBridge {
  getLiveShellRunner(sessionId: string, options?: { create?: boolean }): SessionShellRunner | null;
  hasLiveSession(sessionId: string): boolean;
  isBusy(sessionId: string): boolean;
  resetLiveShell(sessionId: string): 'reset' | 'busy' | 'none';
}

interface ShellTerminalControllerOptions {
  sessions?: ShellTerminalSessionBridge;
  createRunner?: (sessionId: string) => SessionShellRunner;
  maxStandaloneRunners?: number;
  standaloneIdleTtlMs?: number;
  onAcquireKeepAlive?: () => void;
  onReleaseKeepAlive?: () => void;
}

interface ShellTerminalController {
  handleMessage(msg: unknown, sender: chrome.runtime.MessageSender): Promise<ShellTerminalResponse>;
  takeStandaloneRunner(sessionId: string): SessionShellRunner | undefined;
  handleSessionLifecycle(event: 'reset' | 'destroyed', sessionId: string): void;
  getStandalonePoolSize(): number;
  dispose(): void;
}

function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function abortReasonMessage(reason: unknown, fallback = 'Command cancelled by user.'): string {
  if (reason instanceof Error && reason.message) return reason.message;
  if (typeof reason === 'string' && reason.length > 0) return reason;
  return fallback;
}

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

/** 终端显式 `cwd`：绝对 / `~` 路径可指向任意 VFS 目录，相对路径基于会话工作区。 */
function resolveTerminalCwd(sessionId: string, cwd: string): string {
  if (cwd.includes('\0') || hasForbiddenPathSegment(cwd)) {
    throw new Error(`Invalid workspace path: ${cwd}`);
  }
  const abs = cwd.startsWith('/') || cwd === '~' || cwd.startsWith('~/');
  return normalizePath(abs ? cwd : `${workspaceRootForSession(sessionId)}/${cwd}`);
}

function isSecurityViolationMessage(message: string): boolean {
  return (
    message.startsWith('Shell security violation (')
    || message.startsWith('Path escapes session workspace')
    || message.startsWith('Invalid workspace path')
  );
}

function defaultSessionState(sessionId: string): ShellSessionState {
  const workspaceRoot = workspaceRootForSession(sessionId);
  const global = sessionId === GLOBAL_TERMINAL_SESSION_ID;
  return {
    workspaceRoot,
    cwd: global ? '/' : workspaceRoot,
    relativeCwd: global ? '/' : '',
    envKeys: [],
  };
}

function toTerminalState(
  sessionState: ShellSessionState,
  enabled: boolean,
  strictReadOnly: boolean,
): ShellTerminalState {
  return {
    enabled,
    strictReadOnly,
    workspaceRoot: sessionState.workspaceRoot,
    cwd: sessionState.cwd,
    relativeCwd: sessionState.relativeCwd,
    envKeys: sessionState.envKeys,
  };
}

/** 创建可独立测试的 VFS 终端控制器（维护独立 runner 池、在途取消映射与会话生命周期同步）。 */
function createShellTerminalController(
  options: ShellTerminalControllerOptions = {},
): ShellTerminalController {
  const sessions = options.sessions ?? sessionManager;
  const createRunner = options.createRunner ?? ((sid: string) => createSessionShellRunner(
    sid,
    // 独立终端不属于任何对话：默认从 VFS 根目录开始，避免凭空创建保留 ID 的工作区目录。
    sid === GLOBAL_TERMINAL_SESSION_ID ? { defaultCwd: '/' } : undefined,
  ));
  const maxStandaloneRunners = options.maxStandaloneRunners ?? DEFAULT_MAX_STANDALONE_RUNNERS;
  const standaloneIdleTtlMs = options.standaloneIdleTtlMs ?? DEFAULT_STANDALONE_IDLE_TTL_MS;
  const holdKeepAlive = options.onAcquireKeepAlive ?? acquireKeepAlive;
  const dropKeepAlive = options.onReleaseKeepAlive ?? releaseKeepAlive;

  const standalonePool = new Map<string, StandaloneRunnerEntry>();
  const inFlightRequests = new Map<string, InFlightTerminalRequest>();

  function clearEntryTimer(entry: StandaloneRunnerEntry): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  function armIdleTimer(sessionId: string, entry: StandaloneRunnerEntry): void {
    clearEntryTimer(entry);
    if (entry.inFlightCount > 0) return;
    entry.idleTimer = setTimeout(() => {
      if (standalonePool.get(sessionId) === entry && entry.inFlightCount === 0) {
        standalonePool.delete(sessionId);
        entry.idleTimer = null;
        entry.runner.dispose();
      }
    }, standaloneIdleTtlMs);
  }

  /** 将条目刷新到 Map 尾部以维护 LRU 顺序，并在空闲时重设 TTL 计时器。 */
  function touchStandaloneEntry(sessionId: string, entry: StandaloneRunnerEntry): void {
    if (standalonePool.get(sessionId) !== entry) return;
    standalonePool.delete(sessionId);
    standalonePool.set(sessionId, entry);
    if (entry.inFlightCount === 0) {
      armIdleTimer(sessionId, entry);
    }
  }

  function disposeStandaloneEntry(sessionId: string): void {
    const entry = standalonePool.get(sessionId);
    if (!entry) return;
    clearEntryTimer(entry);
    standalonePool.delete(sessionId);
    entry.runner.dispose();
  }

  function abortSessionRequests(sessionId: string, reasonMessage: string): void {
    for (const entry of inFlightRequests.values()) {
      if (entry.sessionId === sessionId) {
        entry.controller.abort(createAbortError(reasonMessage));
      }
    }
  }

  function getOrCreateStandaloneEntry(sessionId: string): StandaloneRunnerEntry | null {
    const existing = standalonePool.get(sessionId);
    if (existing) {
      touchStandaloneEntry(sessionId, existing);
      return existing;
    }

    if (standalonePool.size >= maxStandaloneRunners) {
      let evictId: string | undefined;
      for (const [candidateId, candidate] of standalonePool.entries()) {
        if (candidate.inFlightCount === 0) {
          evictId = candidateId;
          break;
        }
      }
      if (!evictId) {
        return null;
      }
      disposeStandaloneEntry(evictId);
    }

    const entry: StandaloneRunnerEntry = {
      runner: createRunner(sessionId),
      inFlightCount: 0,
      idleTimer: null,
    };
    standalonePool.set(sessionId, entry);
    return entry;
  }

  /** 将历史会话的独立 runner 移交给新加载的活 Chat 会话（不销毁，清掉空闲计时器）。 */
  function takeStandaloneRunner(sessionId: string): SessionShellRunner | undefined {
    const entry = standalonePool.get(sessionId);
    if (!entry) return undefined;
    clearEntryTimer(entry);
    standalonePool.delete(sessionId);
    return entry.runner;
  }

  function handleSessionLifecycle(event: 'reset' | 'destroyed', sessionId: string): void {
    if (event === 'destroyed') {
      abortSessionRequests(sessionId, 'Session was deleted.');
      disposeStandaloneEntry(sessionId);
      return;
    }
    // reset / clearSession
    abortSessionRequests(sessionId, 'Shell sandbox was reset.');
    const entry = standalonePool.get(sessionId);
    if (entry) {
      try {
        entry.runner.reset();
        touchStandaloneEntry(sessionId, entry);
      } catch {
        disposeStandaloneEntry(sessionId);
      }
    }
  }

  async function handleState(sessionId: unknown): Promise<ShellTerminalResponse> {
    if (typeof sessionId !== 'string' || !isValidSessionId(sessionId)) {
      return { ok: false, error: 'Invalid session ID.' };
    }
    const settings = resolveVirtualShellSettings(await virtualShellSettings.getValue());

    const liveRunner = sessions.getLiveShellRunner(sessionId, { create: false });
    if (liveRunner) {
      try {
        await liveRunner.resolveCurrentCwd();
        return {
          ok: true,
          state: toTerminalState(liveRunner.getState(), settings.enabled, settings.strictReadOnly),
        };
      } catch {
        // 竞态下 runner 刚好被销毁时安全回退默认根状态
      }
    }

    if (sessions.hasLiveSession(sessionId)) {
      return {
        ok: true,
        state: toTerminalState(defaultSessionState(sessionId), settings.enabled, settings.strictReadOnly),
      };
    }

    const standalone = standalonePool.get(sessionId);
    if (standalone) {
      touchStandaloneEntry(sessionId, standalone);
      try {
        await standalone.runner.resolveCurrentCwd();
        return {
          ok: true,
          state: toTerminalState(standalone.runner.getState(), settings.enabled, settings.strictReadOnly),
        };
      } catch {
        if (standalonePool.get(sessionId) === standalone) {
          disposeStandaloneEntry(sessionId);
        }
      }
    }

    return {
      ok: true,
      state: toTerminalState(defaultSessionState(sessionId), settings.enabled, settings.strictReadOnly),
    };
  }

  async function handleExec(msg: Record<string, unknown>): Promise<ShellTerminalResponse> {
    const { sessionId, requestId, command, cwd } = msg;
    if (typeof sessionId !== 'string' || !isValidSessionId(sessionId)) {
      return { ok: false, error: 'Invalid session ID.' };
    }
    if (
      typeof requestId !== 'string'
      || requestId.trim().length === 0
      || requestId.length > MAX_REQUEST_ID_LENGTH
    ) {
      return { ok: false, error: 'Invalid terminal request ID.' };
    }
    if (inFlightRequests.has(requestId)) {
      return { ok: false, error: 'Duplicate terminal request ID.' };
    }
    if (typeof command !== 'string' || command.trim().length === 0) {
      return { ok: false, error: 'Shell command must be a non-empty string.' };
    }
    if (command.includes('\0')) {
      return { ok: false, error: 'Shell command contains an invalid NUL byte.' };
    }
    const commandBytes = utf8ByteLength(command);
    if (commandBytes > MAX_SHELL_COMMAND_BYTES) {
      return {
        ok: false,
        error: `Shell command exceeds maximum length (${commandBytes} bytes > ${MAX_SHELL_COMMAND_BYTES} bytes).`,
      };
    }

    let validatedCwd: string | undefined;
    if (cwd !== undefined) {
      if (typeof cwd !== 'string') {
        return { ok: false, error: 'Shell cwd must be a string.' };
      }
      if (cwd.length > 0) {
        try {
          validatedCwd = resolveTerminalCwd(sessionId, cwd);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { ok: false, error: message, securityBlocked: true };
        }
      }
    }

    // 在首个 await 前同步登记在途请求与 keep-alive，避免 await 读设置窗口内漏接 cancel、
    // session_delete（destroySession）或并发重复 requestId，杜绝已删会话工作区被复活。
    const controller = new AbortController();
    inFlightRequests.set(requestId, { sessionId, controller });
    holdKeepAlive();

    let standaloneEntry: StandaloneRunnerEntry | undefined;
    let workspaceMutated = false;

    try {
      const settings = resolveVirtualShellSettings(await virtualShellSettings.getValue());
      if (controller.signal.aborted) {
        return {
          ok: false,
          error: abortReasonMessage(controller.signal.reason),
          cancelled: true,
        };
      }
      if (!settings.enabled) {
        return {
          ok: false,
          error: 'Virtual shell sandbox is disabled in Settings.',
          disabled: true,
        };
      }

      const mode: ShellAccessMode = settings.strictReadOnly ? 'readonly' : 'readwrite';

      let runner: SessionShellRunner;
      const liveRunner = sessions.getLiveShellRunner(sessionId, { create: true });
      if (liveRunner) {
        // 若活会话存在但独立池残留旧条目，立即清理以避免状态分裂
        if (standalonePool.has(sessionId)) {
          disposeStandaloneEntry(sessionId);
        }
        runner = liveRunner;
      } else {
        const entry = getOrCreateStandaloneEntry(sessionId);
        if (!entry) {
          return {
            ok: false,
            error: 'Too many active workspace terminals are running. Please try again shortly.',
          };
        }
        standaloneEntry = entry;
        standaloneEntry.inFlightCount += 1;
        clearEntryTimer(standaloneEntry);
        runner = entry.runner;
      }

      const runResult = await runner.exec({
        command,
        mode,
        // 人工终端直接以全局作用域执行：可读写整个 VFS，系统初始目录本身不可删除 / 改名。
        scope: 'global',
        // 人工终端可直接使用 curl / wget 联网。
        network: true,
        ...(validatedCwd !== undefined ? { cwd: validatedCwd, persistExplicitCwd: true } : {}),
        callId: `term-${requestId}`,
        signal: controller.signal,
        recordUndoCheckpoint: false,
        onBeforeWorkspaceWrite: () => {
          workspaceMutated = true;
        },
      });

      let postState: ShellSessionState;
      try {
        postState = runner.getState();
      } catch {
        postState = defaultSessionState(sessionId);
      }

      return {
        ok: true,
        result: {
          exitCode: runResult.exitCode,
          stdout: runResult.stdout,
          stderr: runResult.stderr,
          durationMs: runResult.durationMs,
          cwd: postState.cwd,
          relativeCwd: postState.relativeCwd,
          truncated: runResult.truncated,
          ...(runResult.spillPath !== undefined ? { spillPath: runResult.spillPath } : {}),
          ...(runResult.outputFilePath !== undefined ? { outputFilePath: runResult.outputFilePath } : {}),
          ...(runResult.changedFiles !== undefined ? { changedFiles: runResult.changedFiles } : {}),
          ...(workspaceMutated ? { mutated: true } : {}),
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const securityBlocked = isSecurityViolationMessage(message);
      const cancelled = !securityBlocked && (
        (error instanceof Error && error.name === 'AbortError')
        || controller.signal.aborted
      );
      return {
        ok: false,
        error: message,
        ...(securityBlocked ? { securityBlocked: true } : {}),
        ...(cancelled ? { cancelled: true } : {}),
        ...(workspaceMutated ? { mutated: true } : {}),
      };
    } finally {
      inFlightRequests.delete(requestId);
      if (standaloneEntry && standalonePool.get(sessionId) === standaloneEntry) {
        standaloneEntry.inFlightCount = Math.max(0, standaloneEntry.inFlightCount - 1);
        if (standaloneEntry.inFlightCount === 0) {
          armIdleTimer(sessionId, standaloneEntry);
        }
      }
      dropKeepAlive();
    }
  }

  function handleCancel(requestId: unknown): ShellTerminalResponse {
    if (
      typeof requestId !== 'string'
      || requestId.trim().length === 0
      || requestId.length > MAX_REQUEST_ID_LENGTH
    ) {
      return { ok: false, error: 'Invalid terminal request ID.' };
    }
    const entry = inFlightRequests.get(requestId);
    if (entry) {
      entry.controller.abort(createAbortError('Command cancelled by user.'));
    }
    return { ok: true };
  }

  async function handleReset(sessionId: unknown): Promise<ShellTerminalResponse> {
    if (typeof sessionId !== 'string' || !isValidSessionId(sessionId)) {
      return { ok: false, error: 'Invalid session ID.' };
    }
    if (sessions.isBusy(sessionId)) {
      return {
        ok: false,
        error: 'Cannot reset sandbox while a conversation turn is running.',
      };
    }

    const settings = resolveVirtualShellSettings(await virtualShellSettings.getValue());

    // `resetLiveShell` 在 await 读设置后复查会话忙碌状态，防止并发开启的对话轮被中途重置
    const liveOutcome = sessions.resetLiveShell(sessionId);
    if (liveOutcome === 'busy') {
      return {
        ok: false,
        error: 'Cannot reset sandbox while a conversation turn is running.',
      };
    }
    if (liveOutcome === 'reset') {
      abortSessionRequests(sessionId, 'Shell sandbox was reset.');
      if (standalonePool.has(sessionId)) {
        disposeStandaloneEntry(sessionId);
      }
      const liveRunner = sessions.getLiveShellRunner(sessionId, { create: false });
      try {
        const state = liveRunner ? liveRunner.getState() : defaultSessionState(sessionId);
        return {
          ok: true,
          state: toTerminalState(state, settings.enabled, settings.strictReadOnly),
        };
      } catch {
        return {
          ok: true,
          state: toTerminalState(defaultSessionState(sessionId), settings.enabled, settings.strictReadOnly),
        };
      }
    }

    abortSessionRequests(sessionId, 'Shell sandbox was reset.');

    const standalone = standalonePool.get(sessionId);
    if (standalone) {
      try {
        standalone.runner.reset();
        touchStandaloneEntry(sessionId, standalone);
        return {
          ok: true,
          state: toTerminalState(standalone.runner.getState(), settings.enabled, settings.strictReadOnly),
        };
      } catch {
        disposeStandaloneEntry(sessionId);
      }
    }

    return {
      ok: true,
      state: toTerminalState(defaultSessionState(sessionId), settings.enabled, settings.strictReadOnly),
    };
  }

  async function handleMessage(
    msg: unknown,
    sender: chrome.runtime.MessageSender,
  ): Promise<ShellTerminalResponse> {
    if (!isExtensionPageSender(sender)) {
      return {
        ok: false,
        error: 'Shell terminal messages are only accepted from extension pages.',
      };
    }
    if (!isShellTerminalMessage(msg)) {
      return { ok: false, error: 'Malformed shell terminal message.' };
    }
    switch (msg.action) {
      case 'state':
        return handleState(msg.sessionId);
      case 'exec':
        return handleExec(msg);
      case 'cancel':
        return handleCancel(msg.requestId);
      case 'reset':
        return handleReset(msg.sessionId);
      default:
        return { ok: false, error: `Unknown shell terminal action: ${String(msg.action)}` };
    }
  }

  function dispose(): void {
    for (const entry of inFlightRequests.values()) {
      entry.controller.abort(createAbortError('Shell terminal handler disposed.'));
    }
    inFlightRequests.clear();
    for (const sessionId of [...standalonePool.keys()]) {
      disposeStandaloneEntry(sessionId);
    }
  }

  return {
    handleMessage,
    takeStandaloneRunner,
    handleSessionLifecycle,
    getStandalonePoolSize: () => standalonePool.size,
    dispose,
  };
}

let registered = false;

/** 注册 VFS 工作区终端 IPC 监听器（在 background 入口调用一次，幂等）。 */
function registerShellTerminalHandler(): void {
  if (registered) return;
  registered = true;

  const controller = createShellTerminalController();
  sessionManager.setStandaloneShellRunnerProvider((sessionId) =>
    controller.takeStandaloneRunner(sessionId),
  );
  sessionManager.onShellSessionLifecycle((event, sessionId) => {
    controller.handleSessionLifecycle(event, sessionId);
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!isShellTerminalMessage(msg)) return false;

    if (!isExtensionPageSender(sender)) {
      sendResponse({
        ok: false,
        error: 'Shell terminal messages are only accepted from extension pages.',
      } satisfies ShellTerminalResponse);
      return true;
    }

    void controller
      .handleMessage(msg, sender)
      .then((response) => sendResponse(response))
      .catch((error) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        } satisfies ShellTerminalResponse);
      });
    return true;
  });
}

// ─── 公开 API ───

export {
  createShellTerminalController,
  registerShellTerminalHandler,
};
export type {
  ShellTerminalController,
  ShellTerminalControllerOptions,
  ShellTerminalSessionBridge,
};
