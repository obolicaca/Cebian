// UX 侧共享的 `CLIENT_PORT` 长连接复用器（页级单例）。
//
// 多栏侧边栏在同一页面内会同时挂载 1–3 个 `useBackgroundAgent` 实例，但遵循
// `lib/ipc/protocol.ts`「每个 UI 实例只保持一条 CLIENT_PORT 长连接」的约定：
// - 由本模块统一拥有 `chrome.runtime.Port`、指数退避重连与 `hello` 握手；
// - 消费方按引用计数挂入/摘除（0→1 建立连接，1→0 断开清理），单栏关闭不影响同页兄弟栏；
// - 携带 `sessionId` 的服务端帧按消费方当前声明的 `getSessionId()` 精准路由，避免并发串栏；
// - 重连成功后自动为所有仍打开的分栏批量补发去重后的 `subscribe`；
// - 全局单例通道（会话列表、录制、MCP App 资源、活跃任务点）通过 `addBridge` 绑定，
//   保证每条端口生命周期事件与全局广播每页只执行一次，不随分栏数倍增。
//
// 本模块是纯传输层：只依赖 `protocol` 与 `instance-id`，不得 import 业务域通道或 React/toast。

import { myInstanceId } from './instance-id';
import { CLIENT_PORT, type ClientMessage, type ServerMessage } from './protocol';

const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_SLOW_RETRY_THRESHOLD = 5;

interface ClientPortConsumer {
  /** 返回该消费者当前关注的 sessionId；重连时由本模块统一重订阅，消息到达时用于精准路由。 */
  getSessionId?: () => string | null;
  /** 重连即将发出 `subscribe` 前触发（如重置审批快照等待标记）。 */
  onBeforeResubscribe?: (sessionId: string) => void;
  /** 收到属于本消费者（或非会话级）的服务端消息。 */
  onMessage: (msg: ServerMessage) => void;
  /** 收到后台 `{ type: 'connected' }` 握手完成帧时触发。 */
  onConnected?: () => void;
  /** 端口断开或发送同步抛错导致连接失效时触发。 */
  onDisconnected?: () => void;
  /** 连续重连达到提示阈值时触发一次。 */
  onReconnectSlow?: () => void;
}

interface ClientPortBridge {
  /** 端口建立（在 `hello` 与重连 `subscribe` 之后）时传入活端口，断开或清场时传 `null`。 */
  onPortChange?: (port: chrome.runtime.Port | null) => void;
  /** 每条非 `connected` 服务端消息只触发一次，供全局单例通道消费。 */
  onMessage?: (msg: ServerMessage) => void;
}

interface ClientPortManagerOptions {
  connect?: () => chrome.runtime.Port;
  instanceId?: string;
  baseDelayMs?: number;
  maxDelayMs?: number;
  slowRetryThreshold?: number;
}

interface ClientPortManager {
  addBridge: (bridge: ClientPortBridge) => () => void;
  attach: (consumer: ClientPortConsumer) => () => void;
  post: (msg: ClientMessage) => boolean;
  hasPort: () => boolean;
  isConnected: () => boolean;
  hasSessionSubscriber: (sessionId: string) => boolean;
  waitForConnected: (timeoutMs: number) => Promise<boolean>;
}

/** 仅由全局通道消费、不面向单个聊天分栏的消息类型（跳过分栏遍历，减少并发噪声）。 */
function isGlobalOnlyMessage(msg: ServerMessage): boolean {
  switch (msg.type) {
    case 'task_activity':
    case 'session_list_result':
    case 'session_list_error':
    case 'session_deleted':
    case 'session_write_failed':
    case 'session_placement_changed':
    case 'turn_bookmark_result':
    case 'recorder_status':
    case 'recorder_session':
    case 'recorder_start_rejected':
    case 'mcp_resource_result':
    case 'memory_organize_state':
      return true;
    default:
      return false;
  }
}

/**
 * 提取消息的会话路由键：
 * - `queue_taken` 靠全局唯一排队项 `id` 精确认领：用户在取回途切会话时原栏仍需收到回包把草稿
 *   暂存到 `deferredEdits` 并解除编辑锁，因此不按当前 `sessionId` 过滤，直接扇出；
 * - `session_forked` 的 `sessionId` 是新建出的分叉会话 id，应按 `sourceSessionId` 路由
 *   （旧协议缺省时退回广播给所有消费者，由各自 `forkPending` 标记自检）；
 * - `session_fork_failed` 按 `sourceSessionId` 路由；
 * - 其余携带非空 `sessionId` 的消息按 `sessionId` 精准投递给对应消费者；
 * - 返回 `null` 表示非会话级消息（如 `prompt_ack`、`queue_taken`、无 `sessionId` 的 `error`），
 *   扇出给各消费者按各自 in-flight 标识自检。
 */
function routeSessionIdOf(msg: ServerMessage): string | null {
  if (msg.type === 'queue_taken') return null;
  if (msg.type === 'session_forked') return msg.sourceSessionId ?? null;
  if (msg.type === 'session_fork_failed') return msg.sourceSessionId;
  if ('sessionId' in msg && typeof msg.sessionId === 'string' && msg.sessionId) {
    return msg.sessionId;
  }
  return null;
}

function createClientPortManager(options: ClientPortManagerOptions = {}): ClientPortManager {
  const connectFn = options.connect ?? (() => chrome.runtime.connect({ name: CLIENT_PORT }));
  const instanceId = options.instanceId ?? myInstanceId;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const slowRetryThreshold = options.slowRetryThreshold ?? DEFAULT_SLOW_RETRY_THRESHOLD;

  let port: chrome.runtime.Port | null = null;
  let connected = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryCount = 0;

  const consumers = new Set<ClientPortConsumer>();
  const bridges = new Set<ClientPortBridge>();
  const connectedWaiters = new Set<(ok: boolean) => void>();

  function settleConnectedWaiters(ok: boolean): void {
    const waiters = Array.from(connectedWaiters);
    connectedWaiters.clear();
    for (const resolve of waiters) resolve(ok);
  }

  function notifyBridgesPort(nextPort: chrome.runtime.Port | null): void {
    for (const bridge of Array.from(bridges)) {
      try {
        bridge.onPortChange?.(nextPort);
      } catch (err) {
        console.warn('[clientPort] bridge onPortChange threw:', err);
      }
    }
  }

  function clearRetryTimer(): void {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleRetry(): void {
    if (consumers.size === 0) return;
    const delay = Math.min(baseDelayMs * 2 ** retryCount, maxDelayMs);
    retryCount += 1;
    if (retryCount === slowRetryThreshold) {
      for (const consumer of Array.from(consumers)) {
        try {
          consumer.onReconnectSlow?.();
        } catch (err) {
          console.warn('[clientPort] consumer onReconnectSlow threw:', err);
        }
      }
    }
    clearRetryTimer();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  }

  function handleDisconnect(targetPort: chrome.runtime.Port): void {
    if (port !== targetPort) return;
    port = null;
    connected = false;
    try {
      targetPort.disconnect();
    } catch {
      /* 对端已断开 */
    }
    notifyBridgesPort(null);
    for (const consumer of Array.from(consumers)) {
      try {
        consumer.onDisconnected?.();
      } catch (err) {
        console.warn('[clientPort] consumer onDisconnected threw:', err);
      }
    }
    if (consumers.size > 0) {
      scheduleRetry();
    }
  }

  function handleMessage(msg: ServerMessage): void {
    if (msg.type === 'connected') {
      retryCount = 0;
      connected = true;
      settleConnectedWaiters(true);
      for (const consumer of Array.from(consumers)) {
        try {
          consumer.onConnected?.();
        } catch (err) {
          console.warn('[clientPort] consumer onConnected threw:', err);
        }
      }
      return;
    }

    for (const bridge of Array.from(bridges)) {
      try {
        bridge.onMessage?.(msg);
      } catch (err) {
        console.warn('[clientPort] bridge onMessage threw:', err);
      }
    }

    if (isGlobalOnlyMessage(msg)) return;

    const targetSessionId = routeSessionIdOf(msg);
    for (const consumer of Array.from(consumers)) {
      if (targetSessionId !== null && consumer.getSessionId?.() !== targetSessionId) continue;
      try {
        consumer.onMessage(msg);
      } catch (err) {
        console.warn('[clientPort] consumer onMessage threw:', err);
      }
    }
  }

  function connect(): void {
    if (consumers.size === 0 || port !== null) return;

    let nextPort: chrome.runtime.Port;
    try {
      nextPort = connectFn();
    } catch {
      scheduleRetry();
      return;
    }

    port = nextPort;
    connected = false;

    nextPort.onMessage.addListener((msg: ServerMessage) => {
      if (port === nextPort) handleMessage(msg);
    });
    nextPort.onDisconnect.addListener(() => {
      handleDisconnect(nextPort);
    });

    // 必须先同步发 hello，再补发重连会话订阅，最后把端口交给全局桥接（sessionListChannel
    // 会在 setPort 时同步补拉列表，放最后可保证绝不抢在 hello 之前到达后台）。
    try {
      nextPort.postMessage({
        type: 'hello',
        instanceId,
      } satisfies ClientMessage);

      const resubscribed = new Set<string>();
      for (const consumer of Array.from(consumers)) {
        const sid = consumer.getSessionId?.();
        if (!sid) continue;
        try {
          consumer.onBeforeResubscribe?.(sid);
        } catch (err) {
          console.warn('[clientPort] consumer onBeforeResubscribe threw:', err);
        }
        if (!resubscribed.has(sid)) {
          resubscribed.add(sid);
          nextPort.postMessage({ type: 'subscribe', sessionId: sid } satisfies ClientMessage);
        }
      }

      notifyBridgesPort(nextPort);
    } catch {
      handleDisconnect(nextPort);
    }
  }

  function teardown(): void {
    clearRetryTimer();
    retryCount = 0;
    connected = false;
    settleConnectedWaiters(false);
    const active = port;
    // 先置空再 disconnect，确保同步触发的 onDisconnect 回调不会误触重连。
    port = null;
    if (active) {
      try {
        active.disconnect();
      } catch {
        /* 忽略已断开端口 */
      }
    }
    notifyBridgesPort(null);
  }

  function addBridge(bridge: ClientPortBridge): () => void {
    bridges.add(bridge);
    if (port !== null) {
      try {
        bridge.onPortChange?.(port);
      } catch (err) {
        console.warn('[clientPort] bridge onPortChange threw:', err);
      }
    }
    return () => {
      bridges.delete(bridge);
    };
  }

  function attach(consumer: ClientPortConsumer): () => void {
    consumers.add(consumer);
    if (port === null && retryTimer === null) {
      connect();
    }
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      consumers.delete(consumer);
      if (consumers.size === 0) {
        teardown();
      }
    };
  }

  function post(msg: ClientMessage): boolean {
    const active = port;
    if (!active) return false;
    try {
      active.postMessage(msg);
      return true;
    } catch {
      handleDisconnect(active);
      return false;
    }
  }

  function hasPort(): boolean {
    return port !== null;
  }

  function isConnected(): boolean {
    return connected;
  }

  function hasSessionSubscriber(sessionId: string): boolean {
    for (const consumer of consumers) {
      if (consumer.getSessionId?.() === sessionId) return true;
    }
    return false;
  }

  function waitForConnected(timeoutMs: number): Promise<boolean> {
    if (port !== null) return Promise.resolve(true);

    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        connectedWaiters.delete(finish);
        resolve(ok && port !== null);
      };
      const timeout = setTimeout(() => finish(false), timeoutMs);
      connectedWaiters.add(finish);
    });
  }

  return {
    addBridge,
    attach,
    post,
    hasPort,
    isConnected,
    hasSessionSubscriber,
    waitForConnected,
  };
}

/** 侧边栏页面级共享长连接实例。 */
const clientPort = createClientPortManager();

// ─── 公开 API ───

export { clientPort, createClientPortManager };
export type {
  ClientPortBridge,
  ClientPortConsumer,
  ClientPortManager,
  ClientPortManagerOptions,
};
