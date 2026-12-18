import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { ComposerDisclosure } from './ComposerDisclosure';
import { ArrowUp, Clock, CornerDownRight, GripVertical, Paperclip, Pencil, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { ResponsiveOverflowMenu } from '@/components/common/ResponsiveOverflowMenu';
import type { QueuedPromptView, QueueMove } from '@/lib/ipc/protocol';
import { oneLine } from '@/lib/utils';
import { t } from '@/lib/i18n';
import { composerPreview } from '@/lib/agent/composer-preview';

interface QueuedMessagesProps {
  queue: QueuedPromptView[];
  /** 上一轮异常结束，队列不会自动发出。 */
  paused: boolean;
  /** 编辑 / 立即发送这类会改输入框或发消息的操作此刻是否可用（发送上锁中不可用）。 */
  disabled?: boolean;
  onSendNow: (id: string) => void;
  onEdit: (item: QueuedPromptView) => void;
  onRemove: (id: string) => void;
  onMove?: (move: QueueMove) => void;
}

interface QueueDrag {
  pointerId: number;
  from: number;
  offset: number;
  x: number;
  y: number;
}

function useQueueOrder(queue: QueuedPromptView[], onMove: QueuedMessagesProps['onMove']) {
  const list = useRef<HTMLUListElement>(null);
  const drag = useRef<QueueDrag | null>(null);
  const focus = useRef<HTMLButtonElement | null>(null);
  const [preview, setPreview] = useState<{ from: number; to: number; shift: number }>();
  const movable = queue.filter(item => item.status === 'queued');

  function cancel() {
    drag.current = null;
    setPreview(undefined);
  }

  // 只在后台回传顺序后恢复焦点。拖动中收到其他窗口的更新则放弃本次操作。
  useLayoutEffect(() => {
    cancel();
    const button = focus.current;
    focus.current = null;
    if (button?.isConnected && (document.activeElement === button || document.activeElement === document.body)) {
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: 'nearest' });
    }
  }, [queue]);

  function move(button: HTMLButtonElement, id: string, targetId?: string) {
    if (!onMove || !targetId || targetId === id) return;
    focus.current = button;
    onMove({ id, targetId, expected: queue.map(({ id, status }) => ({ id, status })) });
  }

  // 外层行留在原位，只有内容随手柄移动。滚动时用实时行位置计算落点。
  function position(current: QueueDrag) {
    const ul = list.current!;
    const { x, y, from, offset } = current;
    const bounds = ul.getBoundingClientRect();
    const source = ul.children[from].getBoundingClientRect();
    const inside = x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom;
    const shift = Math.max(bounds.top - source.top, Math.min(y - offset - source.top, bounds.bottom - source.bottom));
    const center = source.top + shift + source.height / 2;
    const to = inside ? Array.from(ul.children).findIndex(row => {
      const rect = row.getBoundingClientRect();
      return center >= rect.top - 2 && center < rect.bottom + 2;
    }) : -1;
    return { from, to: queue[to]?.status === 'queued' ? to : -1, shift };
  }

  function update(event?: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    if (!current || (event && event.pointerId !== current.pointerId)) return;
    if (event) {
      current.x = event.clientX;
      current.y = event.clientY;
    }
    setPreview(position(current));
  }

  function handle(item: QueuedPromptView, index: number) {
    const disabled = !onMove || item.status === 'steering' || movable.length < 2;
    const hint = disabled ? t(item.status === 'steering' ? 'chat.composer.queue.steering' : 'chat.composer.queue.queued')
      : t('chat.composer.queue.reorder', [String(index + 1)]);
    return <button type="button" disabled={disabled} title={hint} aria-label={hint}
      className="grid h-5 w-3 shrink-0 touch-none select-none place-items-center rounded-sm text-muted-foreground/75 -me-0.5 enabled:cursor-grab enabled:hover:bg-background/70 enabled:hover:text-foreground enabled:active:cursor-grabbing focus-visible:ring-2 focus-visible:ring-ring"
      onPointerDown={event => {
        if (disabled || !event.isPrimary || event.button !== 0 || drag.current) return;
        const button = event.currentTarget;
        button.setPointerCapture(event.pointerId);
        const offset = event.clientY - list.current!.children[index].getBoundingClientRect().top;
        drag.current = { pointerId: event.pointerId, from: index, offset, x: event.clientX, y: event.clientY };
        update(event);
      }}
      onPointerMove={update}
      onPointerUp={event => {
        const current = drag.current;
        if (!current || event.pointerId !== current.pointerId) return;
        const { to } = position({ ...current, x: event.clientX, y: event.clientY });
        cancel();
        move(event.currentTarget, item.id, queue[to]?.id);
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onKeyDown={event => {
        if (drag.current && event.key === 'Escape') {
          event.preventDefault();
          cancel();
          return;
        }
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        if (drag.current) return;
        const next = movable.indexOf(item) + (event.key === 'ArrowUp' ? -1 : 1);
        move(event.currentTarget, item.id, movable[next]?.id);
      }}>
      <GripVertical size={13} aria-hidden />
    </button>;
  }
  return { list, preview, handle, onScroll: () => update() };
}

function QueueActions({ item, disabled, onEdit, onSendNow, onRemove }: Pick<QueuedMessagesProps,
  'disabled' | 'onEdit' | 'onSendNow' | 'onRemove'> & { item: QueuedPromptView }) {
  const remove = useRef<HTMLButtonElement>(null);
  const steering = item.status === 'steering';
  const actions = [
    { label: t('chat.composer.queue.sendNow'), Icon: ArrowUp, run: () => onSendNow(item.id) },
    { label: t('common.edit'), Icon: Pencil, run: () => onEdit(item) },
  ];
  const actionButtonClass = 'size-[22px] shrink-0 text-muted-foreground opacity-75 group-hover:opacity-100 group-hover:text-foreground/85 group-focus-within:opacity-100 hover:bg-background/80 hover:text-foreground dark:hover:bg-background/50';
  return <div className="flex shrink-0 items-center gap-0.5">
    {steering ? (
      <span className="me-1 shrink-0 text-[11px] text-primary">{t('chat.composer.queue.steering')}</span>
    ) : <>
      <div className="flex shrink-0 items-center gap-0.5 @max-[14rem]/composer-disclosure:hidden">
        {actions.map(({ label, Icon, run }) => <Button key={label} type="button" variant="ghost" size="icon-xs"
          className={actionButtonClass} title={label} aria-label={label} disabled={disabled} onClick={run}>
          <Icon className="size-[13px]" />
        </Button>)}
      </div>
      <ResponsiveOverflowMenu label={t('common.moreActions')} fallbackRef={remove}
        triggerClassName={`hidden ${actionButtonClass} @max-[14rem]/composer-disclosure:inline-flex`}>
        {actions.map(({ label, Icon, run }) => <DropdownMenuItem key={label} disabled={disabled} onSelect={run}>
          <Icon />{label}
        </DropdownMenuItem>)}
      </ResponsiveOverflowMenu>
    </>}
    <Button ref={remove} type="button" variant="ghost" size="icon-xs" className={actionButtonClass}
      title={t('common.delete')} aria-label={t('common.delete')} onClick={() => onRemove(item.id)}>
      <X className="size-[13px]" />
    </Button>
  </div>;
}

/** 一条排队消息的单行预览：没打字只挂了斜杠提示词时显示 `/名字`。 */
function previewText(item: QueuedPromptView): string {
  const text = oneLine(composerPreview(item.text));
  const names = item.slashPromptNames ?? [];
  if (names.length === 0) return text || (item.attachmentCount ? t('chat.composer.queue.attachmentCount', item.attachmentCount) : '');
  const prefix = names.map((n) => `/${n}`).join(' ');
  return text ? `${prefix} ${text}` : prefix;
}

/**
 * 输入框上方的排队列表（issue #96）。排队项可立即发送 / 编辑 / 删除；插话中的项已交给
 * agent，只能删除（loop 已取走的删不掉，后台会忽略，等它投进转录后自然消失）。
 */
function QueuedMessages({ queue, paused, disabled, onSendNow, onEdit, onRemove, onMove }: QueuedMessagesProps) {
  const { list, preview, handle, onScroll } = useQueueOrder(queue, onMove);
  return (
    <ComposerDisclosure title={t('chat.composer.queue.count', queue.length)}
      itemKeys={queue.map(item => item.id)} dismissTitle={t('chat.composer.queue.hide')}
      dismissDescription={t('chat.composer.queue.hideDescription')}
      detail={paused ? t('chat.composer.queue.paused') : undefined}>
      {paused && <p className="px-1 text-xs text-muted-foreground">{t('chat.composer.queue.paused')}</p>}
      <ul ref={list} onScroll={onScroll} className="max-h-[min(10rem,18dvh)] space-y-px overflow-y-auto overscroll-contain">
        {queue.map((item, index) => {
          const steering = item.status === 'steering';
          const dragging = preview?.from === index;
          const previewLabel = previewText(item);
          // 插话中的项旁边有文字状态，图标就不再让读屏重复读一遍
          const StatusIcon = steering ? CornerDownRight : Clock;
          return (
            <li key={item.id} className="relative">
              {preview?.to === index && !dragging && <span aria-hidden
                className={`pointer-events-none absolute inset-x-0 z-20 h-0.5 bg-primary ${index < preview.from ? 'top-0' : 'bottom-0'}`} />}
              <div style={dragging ? { transform: `translateY(${preview.shift}px)` } : undefined}
                className={`group flex h-[26px] items-center gap-1.5 rounded-md ps-1 pe-[7px] text-xs transition-colors hover:bg-accent/55 focus-within:bg-accent/40 @max-[18rem]/composer-disclosure:pe-1.5 ${dragging ? 'relative z-10 border border-border bg-card shadow-lg opacity-95' : 'bg-transparent'}`}>
                {handle(item, index)}
                <StatusIcon
                  className={`size-3.5 shrink-0 ${steering ? 'text-primary' : 'text-muted-foreground'}`}
                  {...(steering ? { 'aria-hidden': true } : { 'aria-label': t('chat.composer.queue.queued') })}
                />
                <span className="min-w-0 flex-1 truncate" title={previewLabel}>{previewLabel}</span>
                {item.attachmentCount > 0 && (
                  <span
                    className="flex shrink-0 items-center gap-0.5 text-[11px] text-muted-foreground"
                    title={t('chat.composer.queue.attachmentCount', item.attachmentCount)}
                  >
                    <Paperclip className="size-3" />
                    {item.attachmentCount}
                  </span>
                )}
                <QueueActions item={item} disabled={disabled} onSendNow={onSendNow} onEdit={onEdit} onRemove={onRemove} />
              </div>
            </li>
          );
        })}
      </ul>
    </ComposerDisclosure>
  );
}

// ─── 公开 API ───

export { QueuedMessages };
