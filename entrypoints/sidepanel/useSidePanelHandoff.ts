import { useCallback, useEffect, useRef } from 'react';
import { browser } from 'wxt/browser';
import { pendingSidePanelHandoff, type SidePanelHandoff } from '@/lib/persistence/storage';
import { isOpenSidePanelSessionMessage } from '@/lib/page-actions/types';

type HandoffView = Pick<SidePanelHandoff, 'taskPage' | 'historyTab' | 'historyAutomatic' | 'libraryView' | 'layout'>;
type HandoffMeta = { coldOpen: boolean };

/**
 * 消费「在侧边栏继续」与「返回侧边栏」交接标记：background 固化会话后写入 `{ sessionId, windowId }`
 * 或直发 `OPEN_SIDEPANEL_SESSION_KIND`；仅当 windowId 命中本窗口时交付并清空（多窗口互不误清）。
 *
 * 回调存入 ref，保证路由切换不会反复拆装监听器；若消息在布局水合完成（`ready`）前到达，
 * 立即应答避免后台回退开重复标签页，并把负载暂存到 `ready` 为 true 时再冲刷。
 */
export function useSidePanelHandoff(
  onSession: (sessionId: string, view?: HandoffView, meta?: HandoffMeta) => void,
  enabled = true,
  ready = true,
): void {
  const onSessionRef = useRef(onSession);
  onSessionRef.current = onSession;
  const readyRef = useRef(ready);
  readyRef.current = ready;
  const pendingRef = useRef<{ sessionId: string; view?: HandoffView; meta: HandoffMeta } | null>(null);

  const deliver = useCallback((sessionId: string, view: HandoffView | undefined, meta: HandoffMeta) => {
    if (!readyRef.current) {
      pendingRef.current = { sessionId, view, meta };
      return;
    }
    onSessionRef.current(sessionId, view, meta);
  }, []);

  useEffect(() => {
    if (!ready || !pendingRef.current) return;
    const queued = pendingRef.current;
    pendingRef.current = null;
    onSessionRef.current(queued.sessionId, queued.view, queued.meta);
  }, [ready]);

  useEffect(() => {
    if (!enabled) return;
    let windowId: number | null = null;
    let cancelled = false;

    const openSession: Parameters<typeof browser.runtime.onMessage.addListener>[0] = (message, _sender, respond) => {
      if (isOpenSidePanelSessionMessage(message) && message.windowId === windowId) {
        deliver(message.sessionId, { historyTab: null }, { coldOpen: !readyRef.current });
        respond(true);
      }
    };
    browser.runtime.onMessage.addListener(openSession);

    const consume = async (coldOpen: boolean) => {
      if (windowId == null) return;
      const handoff = await pendingSidePanelHandoff.getValue();
      if (handoff && handoff.windowId === windowId) {
        // 命中本窗口：先清空再交付（清空只由命中窗口做，避免跨窗口互相擦除）。
        await pendingSidePanelHandoff.setValue(null);
        if (!cancelled) deliver(handoff.sessionId, handoff, { coldOpen });
      }
    };

    void browser.windows.getCurrent().then((win) => {
      if (cancelled || typeof win.id !== 'number') return;
      windowId = win.id;
      void consume(true);
    });

    const unwatch = pendingSidePanelHandoff.watch(() => {
      void consume(false);
    });

    return () => {
      cancelled = true;
      browser.runtime.onMessage.removeListener(openSession);
      unwatch();
    };
  }, [deliver, enabled]);
}
