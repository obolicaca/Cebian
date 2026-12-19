// 页面交互的 UX 侧 IPC 入口：内容脚本与侧边栏都从这里向 background 发消息 /
// 订阅指令（background 侧编排在 manager.ts）。仅 UI 上下文导入。

import { browser } from 'wxt/browser';
import type { ModelIdentity } from '@/lib/persistence/storage';
import { vfsLiveUrl } from '@/lib/persistence/vfs-paths';
import {
  PAGE_ACTION_KIND,
  PAGE_ACTION_PORT,
  isCheckSidePanelMessage,
  isCloseSidePanelMessage,
  isPageActionStreamMessage,
  isSuppressMessage,
  type PageActionId,
  type PageActionOutcome,
  type PageActionMessage,
  type PageActionRequest,
  type PageSearchSource,
  type VfsSelectionSource,
} from './types';

async function post(msg: PageActionMessage): Promise<void> {
  // 重载时 sendMessage 可能同步抛错，也可能在后台没有接收者时拒绝。
  try {
    await browser.runtime.sendMessage(msg);
  } catch {}
}

export async function favoritePageSelection(text: string, title: string, markdown?: string, vfsPath?: string): Promise<boolean> {
  const pageUrl = vfsLiveUrl();
  return (await browser.runtime.sendMessage({
    kind: PAGE_ACTION_KIND, type: 'favorite_selection', text, markdown, title, ...(vfsPath !== undefined && { vfsPath }),
    ...(pageUrl && { pageUrl }),
  } satisfies PageActionMessage)) === true;
}

const ORGANIZE_TABS_STATUSES = ['done', 'none', 'partial'] as const;
const ORGANIZE_TABS_ERRORS = ['unsupported', 'failed', 'quota', 'partial'] as const;
type OrganizeTabsStatus = (typeof ORGANIZE_TABS_STATUSES)[number];
type OrganizeTabsError = (typeof ORGANIZE_TABS_ERRORS)[number];
type OrganizeTabsOutcome =
  | { status: OrganizeTabsStatus; undo?: string }
  | { error: OrganizeTabsError };

/** 扩展页（侧边栏 / 独立对话标签页）：调用与悬浮球相同的后台标签页分组接口，整理指定窗口的标签页或撤销上次分组。 */
export async function organizeWindowTabs(
  windowId: number,
  undo?: string,
  model?: ModelIdentity,
): Promise<OrganizeTabsOutcome> {
  try {
    const res: unknown = await browser.runtime.sendMessage({
      kind: 'ball-organize-tabs',
      windowId,
      ...(undo ? { undo } : {}),
      ...(model ? { model } : {}),
    });
    if (res && typeof res === 'object') {
      const record = res as Record<string, unknown>;
      if (typeof record.error === 'string' && (ORGANIZE_TABS_ERRORS as readonly string[]).includes(record.error)) {
        return { error: record.error as OrganizeTabsError };
      }
      if (typeof record.status === 'string' && (ORGANIZE_TABS_STATUSES as readonly string[]).includes(record.status)) {
        return {
          status: record.status as OrganizeTabsStatus,
          ...(typeof record.undo === 'string' && record.undo ? { undo: record.undo } : {}),
        };
      }
    }
    return { error: 'failed' };
  } catch {
    return { error: 'failed' };
  }
}

/** 内容脚本：点击悬浮球，请求 toggle 当前窗口的侧边栏。 */
export function toggleSidePanel(): void {
  void post({ kind: PAGE_ACTION_KIND, type: 'toggle_sidepanel' });
}

export async function openSearchEngine(text: string): Promise<'opened' | 'disabled' | 'failed'> {
  try {
    const result: unknown = await browser.runtime.sendMessage({
      kind: PAGE_ACTION_KIND, type: 'open_search_engine', text: text.slice(0, 20_000),
    });
    return result === 'opened' || result === 'disabled' ? result : 'failed';
  } catch {
    return 'failed';
  }
}

export async function continueSelectionChat(sessionId: string): Promise<boolean> {
  try {
    return (await browser.runtime.sendMessage({
      kind: PAGE_ACTION_KIND, type: 'continue_selection_chat', sessionId,
    } satisfies PageActionMessage)) === true;
  } catch {
    return false;
  }
}

export async function quotePageSelection(
  text: string,
  requestId: string,
  editable = false,
  source?: VfsSelectionSource,
): Promise<boolean> {
  const pageUrl = vfsLiveUrl();
  try {
    return (await browser.runtime.sendMessage({
      kind: PAGE_ACTION_KIND, type: 'quote_selection', text: text.slice(0, 20_000), requestId, editable,
      ...(source && { source }),
      ...(pageUrl && { pageUrl }),
    })) === true;
  } catch {
    return false;
  }
}

/** 侧边栏：上报「本窗口侧边栏已打开」。 */
export function reportSidePanelPresent(windowId: number): void {
  void post({ kind: PAGE_ACTION_KIND, type: 'sidepanel_present', windowId });
}

/** 侧边栏：上报「本窗口侧边栏即将关闭」。 */
export function reportSidePanelGone(windowId: number): void {
  void post({ kind: PAGE_ACTION_KIND, type: 'sidepanel_gone', windowId });
}

/** 侧边栏：订阅 background 的「自关」指令（仅命中自身 windowId 时回调）。返回退订函数。 */
export function subscribeSidePanelCommands(selfWindowId: number, onClose: () => void): () => void {
  const listener: Parameters<typeof browser.runtime.onMessage.addListener>[0] = (m, _sender, respond) => {
    if (isCheckSidePanelMessage(m) && m.windowId === selfWindowId) respond(true);
    if (isCloseSidePanelMessage(m) && m.windowId === selfWindowId) onClose();
  };
  browser.runtime.onMessage.addListener(listener);
  return () => browser.runtime.onMessage.removeListener(listener);
}

/** 内容脚本：点「在侧边栏继续」——把本次划词交互（原文 + 已生成结果）交给 background
 *  固化成会话并开侧边栏。 */
export async function continueInSidePanel(
  actionId: PageActionId,
  text: string,
  result: string,
): Promise<true | string | false> {
  try {
    const response: unknown = await browser.runtime.sendMessage({
      kind: PAGE_ACTION_KIND, type: 'continue_in_sidepanel', actionId, text, result,
    } satisfies PageActionMessage);
    return response === true || typeof response === 'string' ? response : false;
  } catch {
    return false;
  }
}

/** 内容脚本：订阅 background 的「抑制 UI」开关（录制进行中）。返回退订函数。 */
export function subscribeSuppress(cb: (on: boolean) => void): () => void {
  const listener = (m: unknown): void => {
    if (isSuppressMessage(m)) cb(m.on);
  };
  if (browser.runtime?.id) browser.runtime.onMessage.addListener(listener);
  return () => {
    if (browser.runtime?.id) browser.runtime.onMessage.removeListener(listener);
  };
}

/** 内容脚本：挂载时回报存在，让 background 把当前抑制态推回（应对录制中途导航 /
 *  晚挂载错过 on 广播）。 */
export function announcePresent(): void {
  void post({ kind: PAGE_ACTION_KIND, type: 'present' });
}

/** {@link runPageAction} 的流式回调。 */
export interface PageActionStreamHandlers {
  onTranslationModel?: (name: string) => void;
  onDelta: (delta: string) => void;
  onSources: (sources: PageSearchSource[]) => void;
  /** 终态：`transformed` 存在则用它替换展示，`transformError` 表示后处理脚本失败。 */
  onDone: (outcome: PageActionOutcome) => void;
  onError: (message?: string) => void;
}

/**
 * 内容脚本：发起一次划词动作（翻译 / 解释）并接收流式结果。开一个专用端口把请求发给
 * background，chunk / done / error 经同端口回传。返回一个取消函数——断开端口即中止
 * （background 侧监听 onDisconnect 触发 AbortSignal）。回调至多触发一次终态
 * （onDone / onError）。
 */
export function runPageAction(
  request: PageActionRequest,
  handlers: PageActionStreamHandlers,
): () => void {
  const port = browser.runtime.connect({ name: PAGE_ACTION_PORT });
  let settled = false;
  const settle = (fn: () => void) => {
    if (settled) return;
    settled = true;
    fn();
  };

  port.onMessage.addListener((msg: unknown) => {
    if (settled || !isPageActionStreamMessage(msg)) return;
    if (msg.type === 'translationModel') handlers.onTranslationModel?.(msg.name);
    else if (msg.type === 'chunk') handlers.onDelta(msg.delta);
    else if (msg.type === 'sources') handlers.onSources(msg.sources);
    else if (msg.type === 'done') {
      // msg 已过守卫（两个字段互斥），直接把结局原样交给回调。
      const outcome: PageActionOutcome =
        msg.transformed !== undefined
          ? { transformed: msg.transformed }
          : msg.transformError !== undefined
            ? { transformError: msg.transformError }
            : {};
      settle(() => handlers.onDone(outcome));
    }
    else settle(() => handlers.onError(msg.message));
  });
  port.onDisconnect.addListener(() => {
    // background 收尾后会主动断开；若终态已到达则忽略，否则视为异常中断。
    settle(() => handlers.onError());
  });

  const pageUrl = vfsLiveUrl();
  port.postMessage(pageUrl ? { ...request, pageUrl } : request);

  return () => {
    settled = true;
    try {
      port.disconnect();
    } catch {
      // 端口已断开，忽略
    }
  };
}
