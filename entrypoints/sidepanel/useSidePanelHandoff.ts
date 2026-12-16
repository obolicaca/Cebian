import { useEffect } from 'react';
import { browser } from 'wxt/browser';
import { pendingSidePanelHandoff, type SidePanelHandoff } from '@/lib/persistence/storage';
import { isOpenSidePanelSessionMessage } from '@/lib/page-actions/types';

/**
 * 消费「在侧边栏继续」交接标记：background 固化会话后写入 `{ sessionId, windowId }`；
 * 仅当 windowId 命中本窗口时跳转到该会话并清空（多窗口时其它面板不误跳、不误清）。
 *
 * 面板可能刚被打开（写标记可能晚于挂载），故既在拿到 windowId 时读一次，也 watch 后续
 * 写入。仅侧边栏 entrypoint 使用。
 */
export function useSidePanelHandoff(
  onSession: (sessionId: string, view?: Pick<SidePanelHandoff, 'taskPage' | 'historyTab' | 'historyAutomatic' | 'libraryView'>) => void,
  enabled = true,
): void {
  useEffect(() => {
    if (!enabled) return;
    let windowId: number | null = null;
    let cancelled = false;

    const openSession: Parameters<typeof browser.runtime.onMessage.addListener>[0] = (message, _sender, respond) => {
      if (isOpenSidePanelSessionMessage(message) && message.windowId === windowId) {
        onSession(message.sessionId, { historyTab: null });
        respond(true);
      }
    };
    browser.runtime.onMessage.addListener(openSession);

    const consume = async () => {
      if (windowId == null) return;
      const handoff = await pendingSidePanelHandoff.getValue();
      if (handoff && handoff.windowId === windowId) {
        // 命中本窗口：先清空再跳转（清空只由命中窗口做，避免跨窗口互相擦除）。
        await pendingSidePanelHandoff.setValue(null);
        if (!cancelled) onSession(handoff.sessionId, handoff);
      }
    };

    void browser.windows.getCurrent().then((win) => {
      if (cancelled || typeof win.id !== 'number') return;
      windowId = win.id;
      void consume();
    });

    const unwatch = pendingSidePanelHandoff.watch(() => {
      void consume();
    });

    return () => {
      cancelled = true;
      browser.runtime.onMessage.removeListener(openSession);
      unwatch();
    };
  }, [onSession, enabled]);
}
