import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { virtualShellSettings } from '@/lib/persistence/storage';
import { vfs } from '@/lib/persistence/vfs';
import { CEBIAN_MEMORIES_DIR, workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { MAX_SHELL_COMMAND_BYTES, createSessionShellRunner, type SessionShellRunner } from '@/lib/shell/runner';
import {
  GLOBAL_TERMINAL_SESSION_ID,
  SHELL_TERMINAL_MSG_KIND,
  type ShellTerminalExecResponse,
  type ShellTerminalResetResponse,
  type ShellTerminalStateResponse,
} from '@/lib/shell/terminal-protocol';
import { createSessionRunShell } from '@/lib/tools/run-shell';
import { sessionManager } from './chat/session-manager';
import {
  createShellTerminalController,
  registerShellTerminalHandler,
  type ShellTerminalController,
  type ShellTerminalSessionBridge,
} from './shell-terminal';

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const SESSION_C = '33333333-3333-4333-8333-333333333333';

function extensionSender(page = 'vfs.html'): chrome.runtime.MessageSender {
  return {
    id: chrome.runtime.id,
    url: `${chrome.runtime.getURL('')}${page}`,
  };
}

function contentScriptSender(): chrome.runtime.MessageSender {
  return {
    id: chrome.runtime.id,
    url: 'https://example.com/page',
  };
}

function createFakeSessionBridge() {
  const liveRunShells = new Map<string, ReturnType<typeof createSessionRunShell>>();
  const busySessions = new Set<string>();
  const bridge: ShellTerminalSessionBridge = {
    getLiveShellRunner(sessionId, options) {
      const live = liveRunShells.get(sessionId);
      if (!live) return null;
      return options?.create === false ? live.getExistingRunner() : live.getRunner();
    },
    hasLiveSession(sessionId) {
      return liveRunShells.has(sessionId);
    },
    isBusy(sessionId) {
      return busySessions.has(sessionId);
    },
    resetLiveShell(sessionId) {
      if (busySessions.has(sessionId)) return 'busy';
      const live = liveRunShells.get(sessionId);
      if (!live) return 'none';
      live.reset();
      return 'reset';
    },
  };
  return { bridge, liveRunShells, busySessions };
}

let activeControllers: ShellTerminalController[] = [];

function trackController(controller: ShellTerminalController): ShellTerminalController {
  activeControllers.push(controller);
  return controller;
}

beforeEach(async () => {
  fakeBrowser.reset();
  vi.stubGlobal('chrome', fakeBrowser);
  activeControllers = [];
  for (const sid of [SESSION_A, SESSION_B, SESSION_C]) {
    await vfs.rm(workspaceRootForSession(sid), { recursive: true, force: true });
  }
  await virtualShellSettings.setValue({ enabled: true, strictReadOnly: false });
});

afterEach(async () => {
  for (const controller of activeControllers) {
    controller.dispose();
  }
  activeControllers = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const sid of [SESSION_A, SESSION_B, SESSION_C]) {
    await vfs.rm(workspaceRootForSession(sid), { recursive: true, force: true });
  }
});

describe('createShellTerminalController', () => {
  it('starts the global terminal session at the VFS root', async () => {
    const { bridge } = createFakeSessionBridge();
    const controller = trackController(createShellTerminalController({
      sessions: bridge,
      onAcquireKeepAlive: vi.fn(),
      onReleaseKeepAlive: vi.fn(),
    }));
    const res = await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: GLOBAL_TERMINAL_SESSION_ID },
      extensionSender(),
    );
    expect(res).toMatchObject({ ok: true, state: { cwd: '/' } });
  });

  it('rejects non-extension-page senders and invalid session/command inputs', async () => {
    const { bridge } = createFakeSessionBridge();
    const controller = trackController(createShellTerminalController({
      sessions: bridge,
      onAcquireKeepAlive: vi.fn(),
      onReleaseKeepAlive: vi.fn(),
    }));

    const fromWeb = await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: SESSION_A },
      contentScriptSender(),
    );
    expect(fromWeb).toEqual({
      ok: false,
      error: 'Shell terminal messages are only accepted from extension pages.',
    });

    const foreignExt = await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: SESSION_A },
      { id: 'other-extension-id', url: 'chrome-extension://other-extension-id/vfs.html' },
    );
    expect(foreignExt.ok).toBe(false);

    const badSession = await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: '../bad' },
      extensionSender(),
    );
    expect(badSession.ok).toBe(false);

    const emptyCmd = await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'exec', sessionId: SESSION_A, requestId: 'r1', command: '   ' },
      extensionSender(),
    );
    expect(emptyCmd.ok).toBe(false);

    const nulCmd = await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'exec', sessionId: SESSION_A, requestId: 'r2', command: 'echo a\0b' },
      extensionSender(),
    );
    expect(nulCmd.ok).toBe(false);

    const tooLongCmd = await controller.handleMessage(
      {
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'exec',
        sessionId: SESSION_A,
        requestId: 'r3',
        command: `echo ${'a'.repeat(MAX_SHELL_COMMAND_BYTES)}`,
      },
      extensionSender(),
    );
    expect(tooLongCmd.ok).toBe(false);

    const escapingCwd = await controller.handleMessage(
      {
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'exec',
        sessionId: SESSION_A,
        requestId: 'r4',
        command: 'ls',
        cwd: '__proto__',
      },
      extensionSender(),
    );
    expect(escapingCwd).toMatchObject({ ok: false, securityBlocked: true });
  });

  it('executes commands on real VFS, persists cwd/export/tmp, tracks changedFiles/outputFilePath/spillPath, and resets cleanly', async () => {
    const { bridge } = createFakeSessionBridge();
    const acquireKeepAlive = vi.fn();
    const releaseKeepAlive = vi.fn();
    const controller = trackController(createShellTerminalController({
      sessions: bridge,
      onAcquireKeepAlive: acquireKeepAlive,
      onReleaseKeepAlive: releaseKeepAlive,
    }));

    // 初始 state 不会提前分配独立 runner
    const initialState = (await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: SESSION_A },
      extensionSender(),
    )) as ShellTerminalStateResponse;
    expect(initialState).toEqual({
      ok: true,
      state: {
        enabled: true,
        strictReadOnly: false,
        workspaceRoot: workspaceRootForSession(SESSION_A),
        cwd: workspaceRootForSession(SESSION_A),
        relativeCwd: '',
        envKeys: [],
      },
    });
    expect(controller.getStandalonePoolSize()).toBe(0);

    // 1. 创建子目录与文件、切换 cwd、导出变量并写入 /tmp
    const step1 = (await controller.handleMessage(
      {
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'exec',
        sessionId: SESSION_A,
        requestId: 'req-1',
        command: 'mkdir -p reports && cd reports && export REGION=east && echo "a,b" > summary.csv && echo scratch > /tmp/note.txt',
      },
      extensionSender(),
    )) as ShellTerminalExecResponse;

    expect(step1.ok).toBe(true);
    if (!step1.ok) throw new Error(step1.error);
    expect(step1.result.exitCode).toBe(0);
    expect(step1.result.cwd).toBe(`${workspaceRootForSession(SESSION_A)}/reports`);
    expect(step1.result.relativeCwd).toBe('reports');
    expect(step1.result.outputFilePath).toBe(`${workspaceRootForSession(SESSION_A)}/reports/summary.csv`);
    expect(step1.result.changedFiles).toEqual([
      { path: `${workspaceRootForSession(SESSION_A)}/reports/summary.csv`, kind: 'created' },
    ]);
    expect(acquireKeepAlive).toHaveBeenCalledTimes(1);
    expect(releaseKeepAlive).toHaveBeenCalledTimes(1);

    // 2. 后续命令共享持久化 cwd、export 变量与内存 /tmp
    const step2 = (await controller.handleMessage(
      {
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'exec',
        sessionId: SESSION_A,
        requestId: 'req-2',
        command: 'pwd && echo "$REGION" && cat /tmp/note.txt && cat summary.csv',
      },
      extensionSender(),
    )) as ShellTerminalExecResponse;
    expect(step2.ok).toBe(true);
    if (!step2.ok) throw new Error(step2.error);
    expect(step2.result.stdout).toBe(
      `${workspaceRootForSession(SESSION_A)}/reports\neast\nscratch\na,b\n`,
    );

    const midState = (await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: SESSION_A },
      extensionSender(),
    )) as ShellTerminalStateResponse;
    expect(midState).toMatchObject({
      ok: true,
      state: {
        relativeCwd: 'reports',
        envKeys: ['REGION'],
      },
    });

    // 3. 超长输出自动溢写到 .shell-outputs/ 并返回 spillPath
    const spillRes = (await controller.handleMessage(
      {
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'exec',
        sessionId: SESSION_A,
        requestId: 'req-spill',
        command: 'seq 1 3500',
      },
      extensionSender(),
    )) as ShellTerminalExecResponse;
    expect(spillRes.ok).toBe(true);
    if (!spillRes.ok) throw new Error(spillRes.error);
    expect(spillRes.result.truncated).toBe(true);
    expect(spillRes.result.spillPath).toBe(`${workspaceRootForSession(SESSION_A)}/.shell-outputs/term-req-spill.log`);
    expect(await vfs.exists(spillRes.result.spillPath!)).toBe(true);

    // 4. reset 清空 cwd、export 与 /tmp，但保留工作区持久文件
    const resetRes = (await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'reset', sessionId: SESSION_A },
      extensionSender(),
    )) as ShellTerminalResetResponse;
    expect(resetRes).toEqual({
      ok: true,
      state: {
        enabled: true,
        strictReadOnly: false,
        workspaceRoot: workspaceRootForSession(SESSION_A),
        cwd: workspaceRootForSession(SESSION_A),
        relativeCwd: '',
        envKeys: [],
      },
    });

    const afterReset = (await controller.handleMessage(
      {
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'exec',
        sessionId: SESSION_A,
        requestId: 'req-after-reset',
        command: 'test ! -e /tmp/note.txt && test -z "${REGION:-}" && cat reports/summary.csv',
      },
      extensionSender(),
    )) as ShellTerminalExecResponse;
    expect(afterReset.ok).toBe(true);
    if (!afterReset.ok) throw new Error(afterReset.error);
    expect(afterReset.result.exitCode).toBe(0);
    expect(afterReset.result.stdout).toBe('a,b\n');
  });

  it('enforces disabled setting, strictReadOnly mode, and workspace boundary security hard lock', async () => {
    const { bridge } = createFakeSessionBridge();
    const controller = trackController(createShellTerminalController({
      sessions: bridge,
      onAcquireKeepAlive: vi.fn(),
      onReleaseKeepAlive: vi.fn(),
    }));

    await vfs.writeFile(`${workspaceRootForSession(SESSION_A)}/data.txt`, 'hello\n');
    await vfs.writeFile(`${workspaceRootForSession(SESSION_B)}/secret.txt`, 'other-session\n');
    await vfs.writeFile(`${CEBIAN_MEMORIES_DIR}/private.md`, 'top-secret\n');

    try {
      // 1. 人工终端可直接读写整个 VFS；系统初始目录本身不可删除 / 改名
      const readProtected = await controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'sec-1',
          command: 'cat /home/user/.cebian/memories/private.md',
        },
        extensionSender(),
      );
      expect(readProtected).toMatchObject({ ok: true, result: { stdout: 'top-secret\n' } });

      const readCrossSession = await controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'sec-2',
          command: `cat /workspaces/${SESSION_B}/secret.txt`,
        },
        extensionSender(),
      );
      expect(readCrossSession).toMatchObject({ ok: true, result: { stdout: 'other-session\n' } });

      const writeEscape = await controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'sec-3',
          command: 'rm -rf /home/user/.cebian/memories',
        },
        extensionSender(),
      );
      expect(writeEscape).toMatchObject({ ok: false, securityBlocked: true });
      expect(await vfs.exists(`${CEBIAN_MEMORIES_DIR}/private.md`)).toBe(true);

      // 2. strictReadOnly 模式允许读命令，但硬拦截任何写入（含 eval 绕过）
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: true });
      const roRead = (await controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'ro-1',
          command: 'cat data.txt',
        },
        extensionSender(),
      )) as ShellTerminalExecResponse;
      expect(roRead.ok).toBe(true);
      if (roRead.ok) expect(roRead.result.stdout).toBe('hello\n');

      const roWrite = await controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'ro-2',
          command: 'eval "echo hack > evil.txt"',
        },
        extensionSender(),
      );
      expect(roWrite).toMatchObject({ ok: false, securityBlocked: true });
      expect(await vfs.exists(`${workspaceRootForSession(SESSION_A)}/evil.txt`)).toBe(false);

      // 3. 总开关关闭后拒绝执行并在 state 中准确上报 enabled=false
      await virtualShellSettings.setValue({ enabled: false, strictReadOnly: false });
      const disabledState = (await controller.handleMessage(
        { kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: SESSION_A },
        extensionSender(),
      )) as ShellTerminalStateResponse;
      expect(disabledState).toMatchObject({ ok: true, state: { enabled: false } });

      const disabledExec = await controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'dis-1',
          command: 'ls',
        },
        extensionSender(),
      );
      expect(disabledExec).toMatchObject({ ok: false, disabled: true });
    } finally {
      await vfs.rm(`${CEBIAN_MEMORIES_DIR}/private.md`, { force: true });
    }
  });

  it('shares the exact live SessionShellRunner with Chat and hands over standalone runners cleanly on session load', async () => {
    const { bridge, liveRunShells, busySessions } = createFakeSessionBridge();
    const controller = trackController(createShellTerminalController({
      sessions: bridge,
      onAcquireKeepAlive: vi.fn(),
      onReleaseKeepAlive: vi.fn(),
    }));

    await vfs.mkdir(workspaceRootForSession(SESSION_A));
    await vfs.mkdir(`${workspaceRootForSession(SESSION_A)}/sub`);

    // 场景 1：历史会话先在终端里执行 cd & export，随后 Chat 加载该会话并接管同一 runner
    const preLoadExec = await controller.handleMessage(
      {
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'exec',
        sessionId: SESSION_A,
        requestId: 'hist-1',
        command: 'cd sub && export SHARED_FLAG=yes && echo warm > /tmp/shared.txt',
      },
      extensionSender(),
    );
    expect(preLoadExec.ok).toBe(true);
    expect(controller.getStandalonePoolSize()).toBe(1);

    // 模拟 SessionManager 加载会话并接管独立 runner
    const runShell = createSessionRunShell(SESSION_A);
    const adopted = controller.takeStandaloneRunner(SESSION_A);
    expect(adopted).toBeDefined();
    expect(runShell.adoptRunner(adopted!)).toBe(true);
    liveRunShells.set(SESSION_A, runShell);
    expect(controller.getStandalonePoolSize()).toBe(0);

    try {
      // Chat run_shell 直接观测到终端写入的 cwd、export 与 /tmp
      const chatArgs = { command: 'pwd && echo "$SHARED_FLAG" && cat /tmp/shared.txt && export FROM_CHAT=42' };
      await runShell.gate.classify(chatArgs, 'chat-call-1', []);
      runShell.gate.approveExecution('chat-call-1');
      const chatResult = await runShell.tool.execute('chat-call-1', chatArgs);
      expect(chatResult.details.stdout).toBe(`${workspaceRootForSession(SESSION_A)}/sub\nyes\nwarm\n`);

      // 终端反过来也能立刻看到 Chat 导出的变量
      const termCheck = (await controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'live-2',
          command: 'echo "$FROM_CHAT"',
        },
        extensionSender(),
      )) as ShellTerminalExecResponse;
      expect(termCheck.ok).toBe(true);
      if (termCheck.ok) expect(termCheck.result.stdout).toBe('42\n');

      // 会话运行中拒绝 reset
      busySessions.add(SESSION_A);
      const busyReset = await controller.handleMessage(
        { kind: SHELL_TERMINAL_MSG_KIND, action: 'reset', sessionId: SESSION_A },
        extensionSender(),
      );
      expect(busyReset.ok).toBe(false);
      busySessions.delete(SESSION_A);
    } finally {
      runShell.dispose();
    }
  });

  it('cancels an in-flight command via cancel action and aborts on session destruction', async () => {
    const { bridge } = createFakeSessionBridge();
    const controller = trackController(createShellTerminalController({
      sessions: bridge,
      onAcquireKeepAlive: vi.fn(),
      onReleaseKeepAlive: vi.fn(),
    }));

    const execPromise = controller.handleMessage(
      {
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'exec',
        sessionId: SESSION_A,
        requestId: 'slow-1',
        command: 'sleep 10',
      },
      extensionSender(),
    );

    // 等微任务推进进入 runner.exec
    await new Promise((resolve) => setTimeout(resolve, 25));

    const cancelRes = await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'cancel', requestId: 'slow-1' },
      extensionSender(),
    );
    expect(cancelRes).toEqual({ ok: true });

    const execRes = await execPromise;
    expect(execRes.ok).toBe(false);

    // 取消后同一 requestId 不再残留，后续命令正常执行
    const followUp = (await controller.handleMessage(
      {
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'exec',
        sessionId: SESSION_A,
        requestId: 'slow-1',
        command: 'echo recovered',
      },
      extensionSender(),
    )) as ShellTerminalExecResponse;
    expect(followUp.ok).toBe(true);
    if (followUp.ok) expect(followUp.result.stdout).toBe('recovered\n');

    // 会话销毁时立即中止在途命令并回收独立 runner
    const execBeforeDestroy = controller.handleMessage(
      {
        kind: SHELL_TERMINAL_MSG_KIND,
        action: 'exec',
        sessionId: SESSION_A,
        requestId: 'slow-destroy',
        command: 'sleep 10',
      },
      extensionSender(),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    controller.handleSessionLifecycle('destroyed', SESSION_A);
    const destroyedRes = await execBeforeDestroy;
    expect(destroyedRes.ok).toBe(false);
    expect(controller.getStandalonePoolSize()).toBe(0);
  });

  it('evicts least-recently-used standalone runners at pool capacity and after idle TTL', async () => {
    const { bridge } = createFakeSessionBridge();
    const disposedIds: string[] = [];
    const controller = trackController(createShellTerminalController({
      sessions: bridge,
      maxStandaloneRunners: 2,
      standaloneIdleTtlMs: 60,
      createRunner: (sid): SessionShellRunner => {
        const real = createSessionShellRunner(sid);
        return {
          ...real,
          dispose() {
            disposedIds.push(sid);
            real.dispose();
          },
        };
      },
      onAcquireKeepAlive: vi.fn(),
      onReleaseKeepAlive: vi.fn(),
    }));

    // 填充 A 与 B，再触发 A 刷新 LRU 顺序，接着加入 C → B 应被优先淘汰
    await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'exec', sessionId: SESSION_A, requestId: 'lru-a', command: 'echo a' },
      extensionSender(),
    );
    await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'exec', sessionId: SESSION_B, requestId: 'lru-b', command: 'echo b' },
      extensionSender(),
    );
    await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: SESSION_A },
      extensionSender(),
    );
    await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'exec', sessionId: SESSION_C, requestId: 'lru-c', command: 'echo c' },
      extensionSender(),
    );

    expect(controller.getStandalonePoolSize()).toBe(2);
    expect(disposedIds).toEqual([SESSION_B]);

    // 等待空闲 TTL 过期，A 与 C 自动释放
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(controller.getStandalonePoolSize()).toBe(0);
    expect(disposedIds).toEqual([SESSION_B, SESSION_A, SESSION_C]);
  });

  it('persists explicit non-symlink cwd for subsequent terminal commands, flags mutated/cancelled accurately, and handles await-window races', async () => {
    const { bridge, liveRunShells, busySessions } = createFakeSessionBridge();
    const controller = trackController(createShellTerminalController({
      sessions: bridge,
      onAcquireKeepAlive: vi.fn(),
      onReleaseKeepAlive: vi.fn(),
    }));

    const rootA = workspaceRootForSession(SESSION_A);
    await vfs.mkdir(rootA);
    await vfs.mkdir(`${rootA}/reports`);
    await vfs.writeFile(`${rootA}/reports/summary.csv`, 'col\n1\n');
    await vfs.symlink('reports', `${rootA}/sym-reports`);

    try {
      // 1. 显式传入 cwd 启动命令（如从 ShellToolCard 跳转），执行后持久化到该目录，下一条命令无需重传 cwd
      const inReports = (await controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'cwd-1',
          command: 'ls',
          cwd: 'reports',
        },
        extensionSender(),
      )) as ShellTerminalExecResponse;
      expect(inReports.ok).toBe(true);
      if (!inReports.ok) throw new Error(inReports.error);
      expect(inReports.result.relativeCwd).toBe('reports');
      expect(inReports.result.cwd).toBe(`${rootA}/reports`);

      const followInReports = (await controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'cwd-2',
          command: 'cat summary.csv',
        },
        extensionSender(),
      )) as ShellTerminalExecResponse;
      expect(followInReports.ok).toBe(true);
      if (followInReports.ok) {
        expect(followInReports.result.stdout).toBe('col\n1\n');
        expect(followInReports.result.relativeCwd).toBe('reports');
      }

      // 符号链接目录不得被持久化为 cwd
      await controller.handleMessage(
        { kind: SHELL_TERMINAL_MSG_KIND, action: 'reset', sessionId: SESSION_A },
        extensionSender(),
      );
      const symExec = (await controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'cwd-sym',
          command: 'pwd',
          cwd: 'sym-reports',
        },
        extensionSender(),
      )) as ShellTerminalExecResponse;
      expect(symExec.ok).toBe(true);
      if (symExec.ok) expect(symExec.result.relativeCwd).toBe('');

      // 2. 不存在的目录名恰好含 "cancel" 字样时不得误标为 cancelled: true
      const missingCancelDir = await controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'err-cancel-name',
          command: 'ls',
          cwd: 'cancel-dir',
        },
        extensionSender(),
      );
      expect(missingCancelDir.ok).toBe(false);
      if (!missingCancelDir.ok) {
        expect(missingCancelDir.cancelled).toBeUndefined();
        expect(missingCancelDir.error).toContain('cancel-dir');
      }

      // 3. 部分写入后被安全策略拦截时返回 mutated: true，便于 VFS 视图刷新已落盘文件
      const partialBlocked = await controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'mut-partial',
          command: 'echo partial > partial.txt && rm -rf /home/user/.cebian/memories',
        },
        extensionSender(),
      );
      expect(partialBlocked).toMatchObject({ ok: false, securityBlocked: true, mutated: true });
      expect(await vfs.exists(`${rootA}/partial.txt`)).toBe(true);

      // 4. 在 await virtualShellSettings.getValue() 窗口内收到 cancel 或 destroySession，必须立即中止且不创建 runner/写文件
      const origGetValue = virtualShellSettings.getValue.bind(virtualShellSettings);
      const gateCancel = Promise.withResolvers<void>();
      vi.spyOn(virtualShellSettings, 'getValue').mockImplementationOnce(async () => {
        await gateCancel.promise;
        return origGetValue();
      });

      const slowStartExec = controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_B,
          requestId: 'race-cancel',
          command: 'echo should-not-write > never.txt',
        },
        extensionSender(),
      );
      await controller.handleMessage(
        { kind: SHELL_TERMINAL_MSG_KIND, action: 'cancel', requestId: 'race-cancel' },
        extensionSender(),
      );
      gateCancel.resolve();
      const slowStartRes = await slowStartExec;
      expect(slowStartRes).toMatchObject({ ok: false, cancelled: true });
      expect(await vfs.exists(`${workspaceRootForSession(SESSION_B)}/never.txt`)).toBe(false);

      const gateDestroy = Promise.withResolvers<void>();
      vi.spyOn(virtualShellSettings, 'getValue').mockImplementationOnce(async () => {
        await gateDestroy.promise;
        return origGetValue();
      });
      const destroyRaceExec = controller.handleMessage(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_C,
          requestId: 'race-destroy',
          command: 'echo ghost > resurrected.txt',
        },
        extensionSender(),
      );
      controller.handleSessionLifecycle('destroyed', SESSION_C);
      gateDestroy.resolve();
      const destroyRaceRes = await destroyRaceExec;
      expect(destroyRaceRes).toMatchObject({ ok: false, cancelled: true });
      expect(await vfs.exists(`${workspaceRootForSession(SESSION_C)}/resurrected.txt`)).toBe(false);

      // 5. 活会话 reset 必须调用 runShell.reset()（使旧待执行审批失效）且在 await 读设置后复查 busy
      const liveShell = createSessionRunShell(SESSION_A);
      liveRunShells.set(SESSION_A, liveShell);
      try {
        await liveShell.gate.classify({ command: 'echo ok' }, 'pending-approval-call', []);
        liveShell.gate.approveExecution('pending-approval-call');

        const resetLive = await controller.handleMessage(
          { kind: SHELL_TERMINAL_MSG_KIND, action: 'reset', sessionId: SESSION_A },
          extensionSender(),
        );
        expect(resetLive.ok).toBe(true);
        await expect(
          liveShell.tool.execute('pending-approval-call', { command: 'echo ok' }),
        ).rejects.toThrow(/not been approved/i);

        // await 读设置期间会话变忙 → reset 必须拒绝
        const gateBusy = Promise.withResolvers<void>();
        vi.spyOn(virtualShellSettings, 'getValue').mockImplementationOnce(async () => {
          await gateBusy.promise;
          return origGetValue();
        });
        const busyRaceReset = controller.handleMessage(
          { kind: SHELL_TERMINAL_MSG_KIND, action: 'reset', sessionId: SESSION_A },
          extensionSender(),
        );
        busySessions.add(SESSION_A);
        gateBusy.resolve();
        expect((await busyRaceReset).ok).toBe(false);
        busySessions.delete(SESSION_A);
      } finally {
        liveShell.dispose();
      }
    } finally {
      await vfs.unlink(`${rootA}/sym-reports`).catch(() => {});
    }
  });

  it('reports changedFiles from VFS terminal writes without storing unreachable checkpoints or evicting live Chat undo history', async () => {
    const { bridge, liveRunShells } = createFakeSessionBridge();
    const controller = trackController(createShellTerminalController({
      sessions: bridge,
      onAcquireKeepAlive: vi.fn(),
      onReleaseKeepAlive: vi.fn(),
    }));

    const rootA = workspaceRootForSession(SESSION_A);
    const liveShell = createSessionRunShell(SESSION_A);
    liveRunShells.set(SESSION_A, liveShell);

    try {
      // 1. Chat 通过共享 runner 写入一个文件，拿到撤销检查点 ID
      const chatArgs = { command: 'echo from-chat > chat-artifact.txt' };
      await liveShell.gate.classify(chatArgs, 'chat-undo-1', []);
      liveShell.gate.approveExecution('chat-undo-1');
      const chatRes = await liveShell.tool.execute('chat-undo-1', chatArgs);
      const chatCheckpointId = chatRes.details.undoCheckpointId;
      expect(chatCheckpointId).toBeTruthy();

      // 2. 在 VFS 终端连续执行 12 次写操作（超过默认 10 条 FIFO 槽位上限）
      for (let i = 1; i <= 12; i++) {
        const termRes = (await controller.handleMessage(
          {
            kind: SHELL_TERMINAL_MSG_KIND,
            action: 'exec',
            sessionId: SESSION_A,
            requestId: `term-write-${i}`,
            command: `echo line-${i} > term-${i}.txt`,
          },
          extensionSender(),
        )) as ShellTerminalExecResponse;
        expect(termRes.ok).toBe(true);
        if (!termRes.ok) throw new Error(termRes.error);
        expect(termRes.result.changedFiles).toEqual([
          { path: `${rootA}/term-${i}.txt`, kind: 'created' },
        ]);
        expect(termRes.result.mutated).toBe(true);
      }

      // 3. Chat 撤销检查点未被 12 次终端写入淘汰，仍可精确还原 chat-artifact.txt
      const liveRunner = liveShell.getExistingRunner()!;
      const undoRes = await liveRunner.undoCheckpoint(chatCheckpointId!);
      expect(undoRes).toEqual({
        ok: true,
        restored: [{ path: `${rootA}/chat-artifact.txt`, kind: 'created' }],
      });
      expect(await vfs.exists(`${rootA}/chat-artifact.txt`)).toBe(false);
      expect(await vfs.exists(`${rootA}/term-12.txt`)).toBe(true);
    } finally {
      liveShell.dispose();
    }
  });

  it('does not dispose a replacement standalone runner if a stale handleState resolveCurrentCwd rejects', async () => {
    const { bridge } = createFakeSessionBridge();
    const resolveGate = Promise.withResolvers<string>();
    const createdRunners: Array<{ runner: SessionShellRunner; disposeSpy: ReturnType<typeof vi.fn> }> = [];
    let createCount = 0;

    const controller = trackController(createShellTerminalController({
      sessions: bridge,
      createRunner: (sid) => {
        const idx = ++createCount;
        const real = createSessionShellRunner(sid);
        const disposeSpy = vi.fn(() => real.dispose());
        const wrapped: SessionShellRunner = {
          ...real,
          resolveCurrentCwd: idx === 1
            ? () => resolveGate.promise
            : () => real.resolveCurrentCwd(),
          dispose: disposeSpy,
        };
        createdRunners.push({ runner: wrapped, disposeSpy });
        return wrapped;
      },
      onAcquireKeepAlive: vi.fn(),
      onReleaseKeepAlive: vi.fn(),
    }));

    // 创建 1 号 standalone runner
    const exec1 = await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'exec', sessionId: SESSION_A, requestId: 'r-old', command: 'echo old' },
      extensionSender(),
    );
    expect(exec1.ok).toBe(true);
    expect(createdRunners).toHaveLength(1);

    // 发起 state 挂起在 1 号 runner.resolveCurrentCwd()
    const staleStatePromise = controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: SESSION_A },
      extensionSender(),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    // 期间 1 号被销毁并新创建 2 号 standalone runner 写入变量
    controller.handleSessionLifecycle('destroyed', SESSION_A);
    const exec2 = await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'exec', sessionId: SESSION_A, requestId: 'r-new', command: 'export ALIVE=1' },
      extensionSender(),
    );
    expect(exec2.ok).toBe(true);
    expect(createdRunners).toHaveLength(2);
    expect(controller.getStandalonePoolSize()).toBe(1);

    // 1 号 resolveCurrentCwd 拒绝：不得误杀 2 号 runner
    resolveGate.reject(new Error('Shell runner has been disposed.'));
    const staleRes = await staleStatePromise;
    expect(staleRes.ok).toBe(true);
    expect(createdRunners[1].disposeSpy).not.toHaveBeenCalled();
    expect(controller.getStandalonePoolSize()).toBe(1);

    const checkAlive = (await controller.handleMessage(
      { kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: SESSION_A },
      extensionSender(),
    )) as ShellTerminalStateResponse;
    expect(checkAlive).toMatchObject({ ok: true, state: { envKeys: ['ALIVE'] } });
  });
});

describe('registerShellTerminalHandler', () => {
  it('routes chrome.runtime.onMessage for shell terminal requests and ignores unrelated messages', async () => {
    const listeners: Array<
      (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (res: unknown) => void) => boolean | void
    > = [];
    vi.stubGlobal('chrome', {
      ...fakeBrowser,
      runtime: {
        ...fakeBrowser.runtime,
        onMessage: {
          addListener: (fn: (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (res: unknown) => void) => boolean | void) => {
            listeners.push(fn);
          },
        },
      },
    });

    registerShellTerminalHandler();
    expect(listeners).toHaveLength(1);
    const listener = listeners[0];

    // 非终端消息必须返回 false 交给其他监听器
    const unrelatedSend = vi.fn();
    expect(listener({ type: 'other_msg' }, extensionSender(), unrelatedSend)).toBe(false);
    expect(unrelatedSend).not.toHaveBeenCalled();

    // 内容脚本来源同步拒绝
    const webSend = vi.fn();
    expect(
      listener({ kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: SESSION_A }, contentScriptSender(), webSend),
    ).toBe(true);
    expect(webSend).toHaveBeenCalledWith({
      ok: false,
      error: 'Shell terminal messages are only accepted from extension pages.',
    });

    // 扩展页来源异步执行真实命令，随后通过 sessionManager.destroySession 清理
    const execResp = await new Promise<ShellTerminalExecResponse>((resolve) => {
      const keepOpen = listener(
        {
          kind: SHELL_TERMINAL_MSG_KIND,
          action: 'exec',
          sessionId: SESSION_A,
          requestId: 'reg-1',
          command: 'export PING=pong && echo "$PING"',
        },
        extensionSender(),
        (res) => resolve(res as ShellTerminalExecResponse),
      );
      expect(keepOpen).toBe(true);
    });
    expect(execResp.ok).toBe(true);
    if (execResp.ok) expect(execResp.result.stdout).toBe('pong\n');

    sessionManager.destroySession(SESSION_A);
    const afterDestroy = await new Promise<ShellTerminalStateResponse>((resolve) => {
      listener(
        { kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: SESSION_A },
        extensionSender(),
        (res) => resolve(res as ShellTerminalStateResponse),
      );
    });
    expect(afterDestroy).toMatchObject({ ok: true, state: { envKeys: [] } });
  });
});
