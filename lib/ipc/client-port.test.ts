import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createClientPortManager,
  type ClientPortBridge,
  type ClientPortConsumer,
} from '@/lib/ipc/client-port';
import type { ClientMessage, ServerMessage } from '@/lib/ipc/protocol';

interface MockPort {
  port: chrome.runtime.Port;
  posted: ClientMessage[];
  disconnected: boolean;
  failNextPost: boolean;
  emitMessage: (msg: ServerMessage) => void;
  emitDisconnect: () => void;
}

function createMockPort(): MockPort {
  const messageListeners = new Set<(msg: ServerMessage) => void>();
  const disconnectListeners = new Set<() => void>();
  const state: MockPort = {
    posted: [],
    disconnected: false,
    failNextPost: false,
    emitMessage(msg) {
      for (const listener of Array.from(messageListeners)) listener(msg);
    },
    emitDisconnect() {
      state.disconnected = true;
      for (const listener of Array.from(disconnectListeners)) listener();
    },
    port: null as unknown as chrome.runtime.Port,
  };

  state.port = {
    name: 'cebian-client',
    postMessage(msg: ClientMessage) {
      if (state.failNextPost) {
        state.failNextPost = false;
        throw new Error('Port disconnected');
      }
      state.posted.push(msg);
    },
    disconnect() {
      state.disconnected = true;
    },
    onMessage: {
      addListener(fn: (msg: ServerMessage) => void) {
        messageListeners.add(fn);
      },
      removeListener(fn: (msg: ServerMessage) => void) {
        messageListeners.delete(fn);
      },
    },
    onDisconnect: {
      addListener(fn: () => void) {
        disconnectListeners.add(fn);
      },
      removeListener(fn: () => void) {
        disconnectListeners.delete(fn);
      },
    },
  } as unknown as chrome.runtime.Port;

  return state;
}

describe('lib/ipc/client-port 多栏共享端口复用器', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('3 个分栏共享单条端口：仅建连一次、严格按 sessionId 路由且不串栏', () => {
    const ports: MockPort[] = [];
    const manager = createClientPortManager({
      instanceId: 'inst-1',
      connect: () => {
        const mock = createMockPort();
        ports.push(mock);
        return mock.port;
      },
    });

    const received1: ServerMessage[] = [];
    const received2: ServerMessage[] = [];
    const received3: ServerMessage[] = [];
    const connectedSpy = vi.fn();

    const detach1 = manager.attach({
      getSessionId: () => 's1',
      onMessage: (msg) => received1.push(msg),
      onConnected: connectedSpy,
    });
    const detach2 = manager.attach({
      getSessionId: () => 's2',
      onMessage: (msg) => received2.push(msg),
      onConnected: connectedSpy,
    });
    const detach3 = manager.attach({
      getSessionId: () => 's3',
      onMessage: (msg) => received3.push(msg),
      onConnected: connectedSpy,
    });

    expect(ports).toHaveLength(1);
    expect(ports[0].posted[0]).toEqual({ type: 'hello', instanceId: 'inst-1' });
    expect(manager.isConnected()).toBe(false);

    ports[0].emitMessage({ type: 'connected' });
    expect(manager.isConnected()).toBe(true);
    expect(connectedSpy).toHaveBeenCalledTimes(3);

    // 并发会话消息精准隔离
    const s1Start: ServerMessage = { type: 'agent_start', sessionId: 's1' };
    const s2Error: ServerMessage = { type: 'error', sessionId: 's2', error: 'quota exceeded' };
    const s3Tool: ServerMessage = {
      type: 'tool_pending',
      sessionId: 's3',
      toolName: 'ask_user',
      toolCallId: 'call-3',
      args: {},
    };
    const s2Forked: ServerMessage = {
      type: 'session_forked',
      sessionId: 's2-fork-new',
      sourceSessionId: 's2',
      title: 'Forked',
    };
    const s3ForkFailed: ServerMessage = {
      type: 'session_fork_failed',
      sourceSessionId: 's3',
      error: 'disk full',
    };

    ports[0].emitMessage(s1Start);
    ports[0].emitMessage(s2Error);
    ports[0].emitMessage(s3Tool);
    ports[0].emitMessage(s2Forked);
    ports[0].emitMessage(s3ForkFailed);

    expect(received1).toEqual([s1Start]);
    expect(received2).toEqual([s2Error, s2Forked]);
    expect(received3).toEqual([s3Tool, s3ForkFailed]);

    // 非会话级消息（prompt_ack / sessionId: null 错误）扇出给所有分栏供各自按 requestId 识别
    const ack: ServerMessage = { type: 'prompt_ack', requestId: 'req-9', accepted: true };
    const globalErr: ServerMessage = { type: 'error', sessionId: null, error: 'port error' };
    ports[0].emitMessage(ack);
    ports[0].emitMessage(globalErr);

    expect(received1.slice(-2)).toEqual([ack, globalErr]);
    expect(received2.slice(-2)).toEqual([ack, globalErr]);
    expect(received3.slice(-2)).toEqual([ack, globalErr]);

    // 关闭其中两个分栏不会断开共享端口；仅最后一个分栏卸载时断开
    detach2();
    detach3();
    expect(ports[0].disconnected).toBe(false);
    expect(manager.hasPort()).toBe(true);
    expect(manager.hasSessionSubscriber('s1')).toBe(true);
    expect(manager.hasSessionSubscriber('s2')).toBe(false);

    detach1();
    expect(ports[0].disconnected).toBe(true);
    expect(manager.hasPort()).toBe(false);
    expect(manager.isConnected()).toBe(false);
  });

  it('全局桥接只触发一次：onPortChange 严格晚于 hello 与重连 subscribe，全局专属消息不唤醒分栏', () => {
    const ports: MockPort[] = [];
    const order: string[] = [];
    const manager = createClientPortManager({
      instanceId: 'inst-bridge',
      connect: () => {
        const mock = createMockPort();
        const origPost = mock.port.postMessage.bind(mock.port);
        mock.port.postMessage = (msg: ClientMessage) => {
          order.push(`post:${msg.type}${'sessionId' in msg && msg.sessionId ? `:${msg.sessionId}` : ''}`);
          origPost(msg);
        };
        ports.push(mock);
        return mock.port;
      },
    });

    const bridgeMessages: ServerMessage[] = [];
    const bridgePorts: Array<chrome.runtime.Port | null> = [];
    const bridge: ClientPortBridge = {
      onPortChange: (p) => {
        order.push(p ? 'bridge:port' : 'bridge:null');
        bridgePorts.push(p);
      },
      onMessage: (msg) => bridgeMessages.push(msg),
    };
    const removeBridge = manager.addBridge(bridge);

    const pane1Messages: ServerMessage[] = [];
    const pane2Messages: ServerMessage[] = [];
    const detach1 = manager.attach({ getSessionId: () => 's1', onMessage: (m) => pane1Messages.push(m) });
    const detach2 = manager.attach({ getSessionId: () => 's2', onMessage: (m) => pane2Messages.push(m) });

    // hello → initial subscribe(s1) → bridge:port（且附加第二个分栏不重复触发 bridge）
    expect(order).toEqual(['post:hello', 'post:subscribe:s1', 'bridge:port']);
    expect(bridgePorts).toEqual([ports[0].port]);

    // 纯全局消息只发一次给 bridge，不进分栏消费者
    const tasksMsg: ServerMessage = { type: 'task_activity', tasks: [] };
    const listMsg: ServerMessage = { type: 'session_list_result', sessions: [] };
    ports[0].emitMessage(tasksMsg);
    ports[0].emitMessage(listMsg);

    expect(bridgeMessages).toEqual([tasksMsg, listMsg]);
    expect(pane1Messages).toEqual([]);
    expect(pane2Messages).toEqual([]);

    // session_renamed 同时发给全局 bridge（更新历史列表）和命中的分栏（更新栏头标题）
    const renamed: ServerMessage = { type: 'session_renamed', sessionId: 's2', title: 'Renamed' };
    ports[0].emitMessage(renamed);
    expect(bridgeMessages.at(-1)).toEqual(renamed);
    expect(pane1Messages).toEqual([]);
    expect(pane2Messages).toEqual([renamed]);

    detach1();
    expect(bridgePorts).toHaveLength(1);
    detach2();
    expect(bridgePorts).toEqual([ports[0].port, null]);
    removeBridge();
  });

  it('断连与同步 post 失败自动指数退避重连，重连后自动为所有打开分栏去重重订阅并唤醒 waitForConnected', async () => {
    const ports: MockPort[] = [];
    let shouldFailConnect = false;
    const manager = createClientPortManager({
      instanceId: 'inst-reconnect',
      baseDelayMs: 100,
      maxDelayMs: 1_000,
      slowRetryThreshold: 3,
      connect: () => {
        if (shouldFailConnect) throw new Error('SW sleeping');
        const mock = createMockPort();
        ports.push(mock);
        return mock.port;
      },
    });

    const resubscribed: string[] = [];
    const disconnectedSpy = vi.fn();
    const slowSpy = vi.fn();
    let s1: string | null = 's1';
    let s2: string | null = 's2';

    const consumer1: ClientPortConsumer = {
      getSessionId: () => s1,
      onBeforeResubscribe: (id) => resubscribed.push(`c1:${id}`),
      onMessage: vi.fn(),
      onDisconnected: disconnectedSpy,
      onReconnectSlow: slowSpy,
    };
    const consumer2: ClientPortConsumer = {
      getSessionId: () => s2,
      onBeforeResubscribe: (id) => resubscribed.push(`c2:${id}`),
      onMessage: vi.fn(),
      onDisconnected: disconnectedSpy,
      onReconnectSlow: slowSpy,
    };
    const consumer3: ClientPortConsumer = {
      getSessionId: () => null,
      onMessage: vi.fn(),
      onDisconnected: disconnectedSpy,
    };

    const detach1 = manager.attach(consumer1);
    const detach2 = manager.attach(consumer2);
    const detach3 = manager.attach(consumer3);

    ports[0].emitMessage({ type: 'connected' });
    expect(await manager.waitForConnected(500)).toBe(true);

    // 模拟 postMessage 同步抛错触发断连
    ports[0].failNextPost = true;
    expect(manager.post({ type: 'cancel', sessionId: 's1' })).toBe(false);
    expect(manager.hasPort()).toBe(false);
    expect(disconnectedSpy).toHaveBeenCalledTimes(3);

    // 连续失败 2 次以触发第 3 次（slowRetryThreshold=3）重连慢提示
    shouldFailConnect = true;
    await vi.advanceTimersByTimeAsync(100); // retry 2 scheduled (delay 200)
    expect(slowSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200); // retry 3 scheduled (delay 400) -> slow!
    expect(slowSpy).toHaveBeenCalledTimes(2);

    // 等待重连成功
    shouldFailConnect = false;
    const waitPromise = manager.waitForConnected(2_000);
    await vi.advanceTimersByTimeAsync(400);

    expect(ports).toHaveLength(2);
    expect(ports[1].posted).toEqual([
      { type: 'hello', instanceId: 'inst-reconnect' },
      { type: 'subscribe', sessionId: 's1' },
      { type: 'subscribe', sessionId: 's2' },
    ]);
    expect(resubscribed).toEqual(['c1:s1', 'c1:s1', 'c2:s2']);

    ports[1].emitMessage({ type: 'connected' });
    expect(await waitPromise).toBe(true);

    // 单个消费者抛错不牵连兄弟分栏
    const boomConsumer: ClientPortConsumer = {
      getSessionId: () => 's1',
      onMessage: () => {
        throw new Error('boom');
      },
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const detachBoom = manager.attach(boomConsumer);
    ports[1].emitMessage({ type: 'agent_start', sessionId: 's1' });
    expect(consumer1.onMessage).toHaveBeenCalledWith({ type: 'agent_start', sessionId: 's1' });
    expect(warnSpy).toHaveBeenCalled();

    s1 = null;
    s2 = null;
    detachBoom();
    detach1();
    detach2();
    detach3();
  });

  it('同会话多消费者重连只发一次去重 subscribe，且 queue_taken 与缺省 sourceSessionId 的 session_forked 扇出不丢失', async () => {
    const ports: MockPort[] = [];
    const manager = createClientPortManager({
      instanceId: 'inst-dedup',
      baseDelayMs: 50,
      connect: () => {
        const mock = createMockPort();
        ports.push(mock);
        return mock.port;
      },
    });

    const beforeResub: string[] = [];
    const receivedA: ServerMessage[] = [];
    const receivedB: ServerMessage[] = [];
    let sessionA: string | null = 'shared-s1';
    const sessionB: string | null = 'shared-s1';

    const detachA = manager.attach({
      getSessionId: () => sessionA,
      onBeforeResubscribe: (id) => beforeResub.push(`A:${id}`),
      onMessage: (msg) => receivedA.push(msg),
    });
    const detachB = manager.attach({
      getSessionId: () => sessionB,
      onBeforeResubscribe: (id) => beforeResub.push(`B:${id}`),
      onMessage: (msg) => receivedB.push(msg),
    });

    ports[0].emitMessage({ type: 'connected' });
    beforeResub.length = 0;

    // 断连并重连：A 和 B 都关注 shared-s1，两者都收到 onBeforeResubscribe，但端口只发一条 subscribe
    ports[0].emitDisconnect();
    await vi.advanceTimersByTimeAsync(50);

    expect(ports).toHaveLength(2);
    expect(beforeResub).toEqual(['A:shared-s1', 'B:shared-s1']);
    expect(ports[1].posted).toEqual([
      { type: 'hello', instanceId: 'inst-dedup' },
      { type: 'subscribe', sessionId: 'shared-s1' },
    ]);

    // 消费者 A 在 queue_take 在途切到了另一个会话，queue_taken 仍能扇出到达 A（不因 sessionId 变化被丢弃）
    sessionA = 'other-s2';
    const taken: ServerMessage = { type: 'queue_taken', sessionId: 'shared-s1', id: 'q-1', prompt: null };
    const legacyForked: ServerMessage = { type: 'session_forked', sessionId: 'fork-new', title: 'Legacy Fork' };
    ports[1].emitMessage(taken);
    ports[1].emitMessage(legacyForked);

    expect(receivedA).toEqual([taken, legacyForked]);
    expect(receivedB).toEqual([taken, legacyForked]);

    // 仅当全部订阅该会话的消费者都离开后，hasSessionSubscriber 才返回 false
    sessionA = 'shared-s1';
    detachA();
    expect(manager.hasSessionSubscriber('shared-s1')).toBe(true);
    detachB();
    expect(manager.hasSessionSubscriber('shared-s1')).toBe(false);
  });
});
