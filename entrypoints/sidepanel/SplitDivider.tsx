// 分栏之间的垂直分割线：支持鼠标 / 触控拖拽调宽、双击恢复等宽及键盘微调。

import { type KeyboardEvent, type PointerEvent, useRef, useState } from 'react';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';

const KEYBOARD_RESIZE_STEP_PX = 24;

interface SplitDividerProps {
  dividerIndex: number;
  onResize: (dividerIndex: number, deltaPx: number) => void;
  onResetWidths: () => void;
}

function SplitDivider({ dividerIndex, onResize, onResetWidths }: SplitDividerProps) {
  const [dragging, setDragging] = useState(false);
  const dragStateRef = useRef<{ pointerId: number; lastX: number } | null>(null);

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragStateRef.current || dragStateRef.current.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    setDragging(false);
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0 || dragStateRef.current !== null) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStateRef.current = { pointerId: event.pointerId, lastX: event.clientX };
    setDragging(true);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    const deltaPx = event.clientX - state.lastX;
    if (deltaPx === 0) return;
    state.lastX = event.clientX;
    onResize(dividerIndex, deltaPx);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      onResize(dividerIndex, -KEYBOARD_RESIZE_STEP_PX);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      onResize(dividerIndex, KEYBOARD_RESIZE_STEP_PX);
    } else if (event.key === 'Enter' || event.key === 'Home') {
      event.preventDefault();
      onResetWidths();
    }
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t('common.workspace.resizePanes')}
      tabIndex={0}
      data-dragging={dragging || undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={onResetWidths}
      onKeyDown={handleKeyDown}
      className="group relative z-20 -mx-[3.5px] flex w-2 shrink-0 cursor-col-resize select-none touch-none items-stretch justify-center focus-visible:outline-none"
    >
      <span
        aria-hidden
        className={cn(
          'w-px bg-border transition-colors group-hover:w-0.5 group-hover:bg-primary group-focus-visible:w-0.5 group-focus-visible:bg-primary',
          dragging && 'w-0.5 bg-primary',
        )}
      />
    </div>
  );
}

export { SplitDivider };
