// chat 域的会话路由：哪个 UI 窗口（端口）正在看哪些会话。
//
// 这是 **chat 的业务状态**，不是传输概念 —— `ipc/port-registry.ts` 只认识「一条连接」，
// 不该存它不理解的 sessionId。多栏模式下单个 UI 端口可同时展示 1–3 个独立会话，
// 两个问题都由这张表回答：
//   - 广播该发给谁（只发给正在显示这个会话的窗口，避免每个流式帧乘以窗口数）
//   - 某个会话是否还有窗口在看（最后一个观众离开时供 handler 层按用户设置决策）
//
// 本模块只放状态与投递，**不 import `session-manager`** —— 否则
// session-manager → viewers → session-manager 成运行时环，depcruise 会红。因此
// 「断连后按配置继续或中断」这条策略住在 handler 层（`chat/client-handlers.ts`），
// 由它调 `clearViewing(port)` 拿到该端口原本在看的会话集合再决定。

import type { ServerMessage } from '@/lib/ipc/protocol';
import { post } from '../ipc/port-registry';

/** port → 它当前正在看的 sessionId 集合。模块级状态，生命周期 = service worker 生命周期 */
const viewers = new Map<chrome.runtime.Port, Set<string>>();

/**
 * 为某端口登记一个正在查看的会话。`subscribe` / `prompt` / `retry` 等都会调 ——
 * 同一端口可同时登记多个会话（多栏并排场景），互不覆盖。
 */
function addViewing(port: chrome.runtime.Port, sessionId: string): void {
  let set = viewers.get(port);
  if (!set) {
    set = new Set();
    viewers.set(port, set);
  }
  set.add(sessionId);
}

/**
 * 移除某端口对单个会话的订阅（例如该栏切换会话、关闭分栏或 `unsubscribe(sessionId)`）。
 * 该端口其余分栏的订阅保持不动。
 */
function removeViewing(port: chrome.runtime.Port, sessionId: string): boolean {
  const set = viewers.get(port);
  if (!set) return false;
  const removed = set.delete(sessionId);
  if (set.size === 0) viewers.delete(port);
  return removed;
}

/**
 * 清空该端口的所有会话订阅（无参 `unsubscribe` / 端口断连）。
 *
 * 返回该端口此前在看的全部会话 id —— 断连编排据此判断是否按配置中止任务。
 * 表项在返回前已删除，因此紧接着调用 `hasViewer` 不会数到刚走的这条。
 */
function clearViewing(port: chrome.runtime.Port): string[] {
  const previous = viewers.get(port);
  if (!previous) return [];
  viewers.delete(port);
  return Array.from(previous);
}

function isViewing(port: chrome.runtime.Port, sessionId: string): boolean {
  return viewers.get(port)?.has(sessionId) ?? false;
}

/** 是否还有窗口正在看这个会话 */
function hasViewer(sessionId: string): boolean {
  for (const set of viewers.values()) {
    if (set.has(sessionId)) return true;
  }
  return false;
}

/** 投给所有正在看这个会话的窗口（对比传输层的 `broadcastAll` = 所有连接） */
function broadcastToViewers(sessionId: string, msg: ServerMessage): void {
  for (const [port, set] of viewers) {
    if (set.has(sessionId)) post(port, msg);
  }
}

function viewedSessionIds(): Set<string> {
  const result = new Set<string>();
  for (const set of viewers.values()) {
    for (const id of set) result.add(id);
  }
  return result;
}

// ─── 公开 API ───

export { addViewing, removeViewing, clearViewing, isViewing, hasViewer, broadcastToViewers, viewedSessionIds };
