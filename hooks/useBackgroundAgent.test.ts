import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BroadcastMessage, ClientMessage, QueuedPrompt, QueuedPromptView, ServerMessage } from '@/lib/ipc/protocol';
import type { ShellUndoResult } from '@/lib/shell/types';
import { useBackgroundAgent } from './useBackgroundAgent';

vi.mock('@/lib/i18n', () => ({
  getDisplayLanguage: () => 'en',
  t: (key: string, subs?: string[]) => (subs?.length ? `${key}(${subs.join(',')})` : key),
}));

const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

interface MockPort {
  name: string;
  posted: ClientMessage[];
  postMessage: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  onMessage: { addListener: (fn: (msg: ServerMessage) => void) => void };
  onDisconnect: { addListener: (fn: () => void) => void };
  emitMessage(msg: ServerMessage): void;
  emitDisconnect(): void;
}

function createMockPort(name: string): MockPort {
  const messageListeners = new Set<(msg: ServerMessage) => void>();
  const disconnectListeners = new Set<() => void>();
  const posted: ClientMessage[] = [];
  const postMessage = vi.fn((msg: ClientMessage) => {
    posted.push(msg);
  });
  const disconnect = vi.fn();
  return {
    name,
    posted,
    postMessage,
    disconnect,
    onMessage: {
      addListener(fn) {
        messageListeners.add(fn);
      },
    },
    onDisconnect: {
      addListener(fn) {
        disconnectListeners.add(fn);
      },
    },
    emitMessage(msg) {
      for (const fn of [...messageListeners]) fn(msg);
    },
    emitDisconnect() {
      for (const fn of [...disconnectListeners]) fn();
    },
  };
}

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';

describe('useBackgroundAgent.undoShellCheckpoint Port round-trip', () => {
  let root: Root;
  let ports: MockPort[];
  let hookApi: ReturnType<typeof useBackgroundAgent>;

  beforeEach(() => {
    const { window } = parseHTML('<html><body><main></main></body></html>');
    for (const key of ['window', 'document', 'HTMLElement', 'Event', 'MutationObserver', 'Node', 'Element']) {
      vi.stubGlobal(key, window[key]);
    }
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => undefined,
    });
    ports = [];
    vi.stubGlobal('chrome', {
      runtime: {
        connect: vi.fn(({ name }: { name: string }) => {
          const port = createMockPort(name);
          ports.push(port);
          return port;
        }),
      },
    });
    root = createRoot(document.querySelector('main')!);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function mountHook() {
    function Probe() {
      hookApi = useBackgroundAgent({});
      return null;
    }
    await act(async () => {
      root.render(createElement(Probe));
    });
    expect(ports).toHaveLength(1);
    await act(async () => {
      ports[0].emitMessage({ type: 'connected' });
    });
    return ports[0];
  }

  it('deduplicates in-flight requests, resolves normal/conflict/force results, and ignores stale responses after session switch', async () => {
    const port = await mountHook();
    await act(async () => {
      hookApi.subscribe(SESSION_A);
    });

    // 1. 同一 checkpoint 在途重复点击共享同一 Promise，仅发送一次 shell_undo
    const p1 = hookApi.undoShellCheckpoint('cp-1', false);
    const p1Dup = hookApi.undoShellCheckpoint('cp-1', false);
    expect(p1Dup).toBe(p1);
    const undoMsgs1 = port.posted.filter((m): m is Extract<ClientMessage, { type: 'shell_undo' }> => m.type === 'shell_undo');
    expect(undoMsgs1).toHaveLength(1);
    expect(undoMsgs1[0]).toMatchObject({
      type: 'shell_undo',
      sessionId: SESSION_A,
      checkpointId: 'cp-1',
    });
    expect(undoMsgs1[0].requestId).toBeTruthy();

    // 返回 conflict
    await act(async () => {
      port.emitMessage({
        type: 'shell_undo_result',
        sessionId: SESSION_A,
        checkpointId: 'cp-1',
        requestId: undoMsgs1[0].requestId,
        result: { ok: false, reason: 'conflict', conflicts: [`/workspaces/${SESSION_A}/a.txt`] },
      });
    });
    expect(await p1).toEqual({
      ok: false,
      reason: 'conflict',
      conflicts: [`/workspaces/${SESSION_A}/a.txt`],
    });

    // 2. 在途切走会话再切回并发起新请求：旧请求的迟到回包不得污染新请求（依赖 requestId 精确匹配）
    const staleReq = hookApi.undoShellCheckpoint('cp-2', false);
    const staleSent = port.posted.filter((m): m is Extract<ClientMessage, { type: 'shell_undo' }> => m.type === 'shell_undo').at(-1)!;

    await act(async () => {
      hookApi.subscribe(SESSION_B);
    });
    // 切换会话时静默取消旧 waiter（不伪装为 not_found / 过期）
    expect(await staleReq).toEqual({ ok: false, reason: 'cancelled' });

    await act(async () => {
      hookApi.subscribe(SESSION_A);
    });
    const freshReq = hookApi.undoShellCheckpoint('cp-2', true);
    const freshSent = port.posted.filter((m): m is Extract<ClientMessage, { type: 'shell_undo' }> => m.type === 'shell_undo').at(-1)!;
    expect(freshSent.force).toBe(true);
    expect(freshSent.requestId).not.toBe(staleSent.requestId);

    // 先到达旧请求的过期/失败回包：必须被忽略！
    let freshSettled = false;
    void freshReq.then(() => { freshSettled = true; });
    await act(async () => {
      port.emitMessage({
        type: 'shell_undo_result',
        sessionId: SESSION_A,
        checkpointId: 'cp-2',
        requestId: staleSent.requestId,
        result: { ok: false, reason: 'not_found' },
      });
      await Promise.resolve();
    });
    expect(freshSettled).toBe(false);

    // 真正匹配的新回包到达后正常完成
    const okResult: ShellUndoResult = {
      ok: true,
      restored: [{ path: `/workspaces/${SESSION_A}/a.txt`, kind: 'modified' }],
    };
    await act(async () => {
      port.emitMessage({
        type: 'shell_undo_result',
        sessionId: SESSION_A,
        checkpointId: 'cp-2',
        requestId: freshSent.requestId,
        result: okResult,
      });
    });
    expect(await freshReq).toEqual(okResult);
  });

  it('settles in-flight undo waiters cleanly on disconnect, unsubscribe, and synchronous postMessage throw', async () => {
    const port = await mountHook();
    await act(async () => {
      hookApi.subscribe(SESSION_A);
    });

    // 1. 端口断开时结算为 error（可重试）
    const pDisconnect = hookApi.undoShellCheckpoint('cp-dc', false);
    await act(async () => {
      port.emitDisconnect();
    });
    expect(await pDisconnect).toEqual({
      ok: false,
      reason: 'error',
      error: 'chat.session.notConnected',
    });

    // 断连期间直接调用立即返回 notConnected 错误
    expect(await hookApi.undoShellCheckpoint('cp-offline', false)).toEqual({
      ok: false,
      reason: 'error',
      error: 'chat.session.notConnected',
    });

    // 重新挂载测试 unsubscribe 与 postMessage 同步抛错
    await act(async () => root.unmount());
    root = createRoot(document.querySelector('main')!);
    ports = [];
    const port2 = await mountHook();
    await act(async () => {
      hookApi.subscribe(SESSION_A);
    });

    const pUnsub = hookApi.undoShellCheckpoint('cp-unsub', false);
    await act(async () => {
      hookApi.unsubscribe();
    });
    expect(await pUnsub).toEqual({ ok: false, reason: 'cancelled' });

    await act(async () => {
      hookApi.subscribe(SESSION_A);
    });
    port2.postMessage.mockImplementationOnce(() => {
      throw new Error('Port disconnected');
    });
    expect(await hookApi.undoShellCheckpoint('cp-throw', false)).toEqual({
      ok: false,
      reason: 'error',
      error: 'chat.session.notConnected',
    });
  });

  it('reconciles optimistic retry, editMessage, and normal send queued+removed/taken during shell_undo without wiping branchInfo', async () => {
    const port = await mountHook();
    await act(async () => {
      hookApi.subscribe(SESSION_A);
    });

    const initialMessages: BroadcastMessage[] = [
      { role: 'user', content: [{ type: 'text', text: '<user-request>first question</user-request>' }], timestamp: 1, entryId: 'e-user-1' } as BroadcastMessage,
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'first reply' }],
        timestamp: 2,
        stopReason: 'stop',
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
        entryId: 'e-asst-1',
      } as unknown as BroadcastMessage,
    ];
    const branchInfo = {
      'e-user-1': { index: 0, count: 2, siblings: ['e-user-1', 'e-user-1b'] },
    };

    await act(async () => {
      port.emitMessage({
        type: 'session_state',
        sessionId: SESSION_A,
        title: 'Shell Undo Session',
        provider: 'openai',
        model: 'gpt-5',
        thinkingLevel: 'off',
        approvalPolicy: 'full',
        messages: initialMessages,
        branchInfo,
        isRunning: false,
        isCompacting: false,
        pendingTools: [],
        pendingPermissions: [],
      });
    });

    expect(hookApi.state.messages).toHaveLength(2);
    expect(hookApi.state.branchInfo).toEqual(branchInfo);
    expect(hookApi.state.sessionTitle).toBe('Shell Undo Session');
    expect(hookApi.state.approvalPolicy).toBe('full');
    expect(hookApi.state.isAgentRunning).toBe(false);

    // 启动 shell_undo（期间 isAgentRunning 仍为 false）
    const undoPromise = hookApi.undoShellCheckpoint('cp-reconcile', false);
    const undoSent = port.posted.filter((m): m is Extract<ClientMessage, { type: 'shell_undo' }> => m.type === 'shell_undo').at(-1)!;
    expect(hookApi.state.isAgentRunning).toBe(false);

    const authoritativeIdleSnapshot: ServerMessage = {
      type: 'session_state',
      sessionId: SESSION_A,
      messages: initialMessages,
      isRunning: false,
      isCompacting: false,
      pendingTools: [],
      pendingPermissions: [],
    };

    // 1. 乐观 retry() 截断消息并置 isAgentRunning: true → 收到权威 session_state 后原子回滚且保留 branchInfo/title/policy
    await act(async () => {
      hookApi.retry();
    });
    expect(hookApi.state.isAgentRunning).toBe(true);
    expect(hookApi.state.messages).toHaveLength(1);

    await act(async () => {
      port.emitMessage(authoritativeIdleSnapshot);
    });
    expect(hookApi.state.isAgentRunning).toBe(false);
    expect(hookApi.state.messages).toEqual(initialMessages);
    expect(hookApi.state.branchInfo).toEqual(branchInfo);
    expect(hookApi.state.sessionTitle).toBe('Shell Undo Session');
    expect(hookApi.state.approvalPolicy).toBe('full');

    // 2. 乐观 editMessage() 替换气泡并剥离 entryId → 收到权威 session_state 后原子恢复原消息与 entryId
    await act(async () => {
      hookApi.editMessage('e-user-1', { text: 'edited question' });
    });
    expect(hookApi.state.isAgentRunning).toBe(true);
    expect(hookApi.state.messages).toHaveLength(1);
    expect(hookApi.state.messages[0].entryId).toBeUndefined();

    await act(async () => {
      port.emitMessage(authoritativeIdleSnapshot);
    });
    expect(hookApi.state.isAgentRunning).toBe(false);
    expect(hookApi.state.messages).toEqual(initialMessages);
    expect(hookApi.state.branchInfo).toEqual(branchInfo);

    // 3. 普通 send() 插入乐观气泡并置 isAgentRunning: true → 收到 session_state + queue_updated 清掉幽灵气泡并进入队列
    await act(async () => {
      const dispatchRes = await hookApi.send('queued during undo');
      expect(dispatchRes).toEqual({ status: 'dispatched', sessionId: SESSION_A });
    });
    expect(hookApi.state.isAgentRunning).toBe(true);
    expect(hookApi.state.messages).toHaveLength(3);

    const queuedView: QueuedPromptView = {
      id: 'q-undo-1',
      text: 'queued during undo',
      attachmentCount: 0,
      status: 'queued',
    };
    await act(async () => {
      port.emitMessage(authoritativeIdleSnapshot);
      port.emitMessage({
        type: 'queue_updated',
        sessionId: SESSION_A,
        queue: [queuedView],
        paused: false,
      });
    });
    expect(hookApi.state.isAgentRunning).toBe(false);
    expect(hookApi.state.messages).toEqual(initialMessages);
    expect(hookApi.state.queue).toEqual([queuedView]);
    expect(hookApi.state.branchInfo).toEqual(branchInfo);

    // 4. 在 undo 完成前 removeQueued → 队列清空且界面不滞留在运行态
    await act(async () => {
      hookApi.removeQueued('q-undo-1');
      port.emitMessage({
        type: 'queue_updated',
        sessionId: SESSION_A,
        queue: [],
        paused: false,
      });
    });
    expect(hookApi.state.queue).toEqual([]);
    expect(hookApi.state.isAgentRunning).toBe(false);
    expect(hookApi.state.messages).toEqual(initialMessages);

    // 5. 再次普通 send() 后在 undo 完成前 takeQueued 取回编辑 → 返回原 prompt、队列清空且不滞留
    await act(async () => {
      await hookApi.send('queued then taken');
    });
    expect(hookApi.state.isAgentRunning).toBe(true);
    expect(hookApi.state.messages).toHaveLength(3);

    const queuedView2: QueuedPromptView = {
      id: 'q-undo-2',
      text: 'queued then taken',
      attachmentCount: 0,
      status: 'queued',
    };
    await act(async () => {
      port.emitMessage(authoritativeIdleSnapshot);
      port.emitMessage({
        type: 'queue_updated',
        sessionId: SESSION_A,
        queue: [queuedView2],
        paused: false,
      });
    });
    expect(hookApi.state.isAgentRunning).toBe(false);
    expect(hookApi.state.messages).toEqual(initialMessages);
    expect(hookApi.state.queue).toEqual([queuedView2]);

    const takenPrompt: QueuedPrompt = {
      id: 'q-undo-2',
      text: 'queued then taken',
      attachments: [],
      turn: {},
    };
    let takePromise!: ReturnType<typeof hookApi.takeQueued>;
    await act(async () => {
      takePromise = hookApi.takeQueued('q-undo-2');
      port.emitMessage({
        type: 'queue_updated',
        sessionId: SESSION_A,
        queue: [],
        paused: false,
      });
      port.emitMessage({
        type: 'queue_taken',
        sessionId: SESSION_A,
        id: 'q-undo-2',
        prompt: takenPrompt,
      });
    });
    expect(await takePromise).toEqual({ status: 'taken', prompt: takenPrompt });

    // undo 结束且队列已空：界面保持空闲、消息与 branchInfo 完整
    await act(async () => {
      port.emitMessage({
        type: 'shell_undo_result',
        sessionId: SESSION_A,
        checkpointId: 'cp-reconcile',
        requestId: undoSent.requestId,
        result: { ok: true, restored: [{ path: `/workspaces/${SESSION_A}/a.txt`, kind: 'modified' }] },
      });
    });
    expect(await undoPromise).toEqual({
      ok: true,
      restored: [{ path: `/workspaces/${SESSION_A}/a.txt`, kind: 'modified' }],
    });
    expect(hookApi.state.isAgentRunning).toBe(false);
    expect(hookApi.state.messages).toEqual(initialMessages);
    expect(hookApi.state.queue).toEqual([]);
    expect(hookApi.state.branchInfo).toEqual(branchInfo);
  });
});
