// 划词工具条把手的指针拖拽（网页版 / VFS 版 / 回复版共用）。
// 按住把手拖动工具条：位置夹在视口内（边距 gap），指针捕获丢失 / 窗口失焦时收敛。
// 调用方持有 dragPosRef（自定义位置，重排时优先）与 draggingRef（拖拽中抑制选区结算）。

import { useCallback, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';

interface ToolbarPosition {
  left: number;
  top: number;
}

interface ToolbarDragOptions {
  /** 工具条本体（量宽高用）。 */
  barRef: RefObject<HTMLElement | null>;
  /** 自定义位置（null = 未拖拽过，按选区锚定）。不传则内部自持（网页版 state 化位置）。 */
  dragPosRef?: RefObject<ToolbarPosition | null>;
  /** 拖拽中标记（选区结算监听据此跳过）。不传则内部自持。 */
  draggingRef?: RefObject<boolean>;
  /** 视口边距。 */
  gap: number;
  /** 拖拽起点：缺省读 dragPosRef；网页版传 state 化的位置。 */
  basePosition?: () => ToolbarPosition | null;
  /** 位置更新回调：VFS 版 setState；回复版直接写 style。 */
  onMove: (position: ToolbarPosition) => void;
  /** pointerup 收敛前回调（回复版记录被忽略的那次 pointerup，避免拖完误触选区结算）。 */
  onEnd?: (event: PointerEvent) => void;
  /** 拖拽起止时切换把手光标（回复版 grab/grabbing）。 */
  cursorFeedback?: boolean;
  /** window 级结束监听用捕获阶段（回复版如此，先于页面自身监听）。 */
  captureEnd?: boolean;
  /** 把手 pointerdown 是否 stopPropagation（回复版阻止冒泡到消息选区监听）。 */
  stopPropagation?: boolean;
}

function useToolbarDrag(options: ToolbarDragOptions) {
  const { barRef, gap, captureEnd } = options;
  const ownDragPosRef = useRef<ToolbarPosition | null>(null);
  const ownDraggingRef = useRef<boolean>(false);
  const dragPosRef = options.dragPosRef ?? ownDragPosRef;
  const draggingRef = options.draggingRef ?? ownDraggingRef;
  const cleanupRef = useRef<(() => void) | null>(null);
  // 回调每帧渲染都会变；拖拽闭包读最新值，避免把 onMove 等放进依赖导致重挂监听。
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const startDrag = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const current = optionsRef.current;
    const bar = barRef.current;
    const base = current.basePosition
      ? current.basePosition()
      : dragPosRef.current ?? (bar
        ? { left: bar.getBoundingClientRect().left, top: bar.getBoundingClientRect().top }
        : null);
    if (!bar || !base) return;
    event.preventDefault();
    if (current.stopPropagation) event.stopPropagation();
    cleanupRef.current?.();
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    const handle = event.currentTarget;
    draggingRef.current = true;
    if (current.cursorFeedback) handle.style.cursor = 'grabbing';
    try {
      handle.setPointerCapture(pointerId);
    } catch {
      // 指针已释放时可能抛，不影响 window 级拖拽监听。
    }
    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      const currentBar = barRef.current;
      const maxLeft = Math.max(gap, window.innerWidth - (currentBar?.offsetWidth ?? 0) - gap);
      const maxTop = Math.max(gap, window.innerHeight - (currentBar?.offsetHeight ?? 0) - gap);
      const next = {
        left: Math.min(maxLeft, Math.max(gap, base.left + (moveEvent.clientX - startX))),
        top: Math.min(maxTop, Math.max(gap, base.top + (moveEvent.clientY - startY))),
      };
      dragPosRef.current = next;
      optionsRef.current.onMove(next);
    };
    const cleanup = () => {
      draggingRef.current = false;
      if (optionsRef.current.cursorFeedback) handle.style.cursor = 'grab';
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerEnd, captureEnd);
      window.removeEventListener('pointercancel', onPointerEnd, captureEnd);
      window.removeEventListener('blur', cleanup);
      handle.removeEventListener('lostpointercapture', onLostCapture);
      cleanupRef.current = null;
    };
    const onPointerEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return;
      optionsRef.current.onEnd?.(endEvent);
      cleanup();
    };
    const onLostCapture = (captureEvent: PointerEvent) => {
      if (captureEvent.pointerId !== pointerId) return;
      queueMicrotask(() => {
        if (cleanupRef.current === cleanup) cleanup();
      });
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerEnd, captureEnd);
    window.addEventListener('pointercancel', onPointerEnd, captureEnd);
    window.addEventListener('blur', cleanup);
    handle.addEventListener('lostpointercapture', onLostCapture);
    cleanupRef.current = cleanup;
  }, [barRef, dragPosRef, draggingRef, gap, captureEnd]);

  return { startDrag, dragCleanupRef: cleanupRef };
}

export { useToolbarDrag };
export type { ToolbarPosition, ToolbarDragOptions };
