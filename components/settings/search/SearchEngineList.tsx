import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { AlertTriangle, ChevronRight, GripVertical, Ellipsis, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import {
  DropdownMenu,
  OverflowMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { searchEngineHost, type ResolvedSearchEngine } from '@/lib/search/engines';
import { t } from '@/lib/i18n';

interface SearchEngineListProps {
  /** 全部引擎（含停用的），已按回退顺序。 */
  engines: ResolvedSearchEngine[];
  onToggle: (id: string, enabled: boolean) => void;
  onMove: (id: string, target: string | -1 | 1) => Promise<boolean>;
  onReset: (id: string) => void;
  onDelete: (id: string) => void;
  onEdit: (id: string) => void;
  onCreate: () => void;
}

/** 名称旁的小标签（首选 / 自定义 / 已修改）：复用 Badge，只调尺寸与配色。 */
function Tag({ children, accent = false }: { children: string; accent?: boolean }) {
  return (
    <Badge
      variant="outline"
      className={
        accent
          ? 'h-[17px] px-1.5 text-[10.5px] border-transparent bg-primary/10 text-primary'
          : 'h-[17px] px-1.5 text-[10.5px] bg-muted text-muted-foreground'
      }
    >
      {children}
    </Badge>
  );
}

interface EngineDrag {
  list: HTMLUListElement;
  pointerId: number;
  from: number;
  offset: number;
  x: number;
  y: number;
}

// 外层行留在原位，滚动时重新测量。预览和松手共用受列表边界约束的行中心。
function position({ list, from, offset, x, y }: EngineDrag) {
  const bounds = list.getBoundingClientRect();
  const source = list.children[from].getBoundingClientRect();
  const shift = Math.max(bounds.top - source.top, Math.min(y - offset - source.top, bounds.bottom - source.bottom));
  const center = source.top + shift + source.height / 2;
  // 指针捕获后事件目标始终是手柄，必须排除滚动裁剪和导航遮挡的部分。
  const inside = x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom &&
    list.contains(document.elementFromPoint(x, y));
  const to = inside ? Array.from(list.children).findIndex(row => {
    const rect = row.getBoundingClientRect();
    return center >= rect.top && center < rect.bottom;
  }) : -1;
  return { from, to, shift };
}

/** 序号包含停用项，首选标记只跟随已保存顺序里的第一个启用项。 */
export function SearchEngineList({ engines, onToggle, onMove, onReset, onDelete, onEdit, onCreate }: SearchEngineListProps) {
  const [pendingDelete, setPendingDelete] = useState<ResolvedSearchEngine | null>(null);
  const preferredId = engines.find((e) => e.enabled)?.id;
  const order = engines.map(engine => engine.id).join(',');
  const focus = useRef<{ button: HTMLButtonElement } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const drag = useRef<EngineDrag | null>(null);
  const [preview, setPreview] = useState<ReturnType<typeof position>>();

  function cancel() {
    drag.current = null;
    setPreview(undefined);
  }

  function start(event: PointerEvent<HTMLButtonElement>, from: number) {
    if (!event.isPrimary || event.button !== 0 || drag.current || !list.current) return;
    const offset = event.clientY - list.current.children[from].getBoundingClientRect().top;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { list: list.current, from, offset, pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    setPreview(position(drag.current));
  }

  function update(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    if (!current || event.pointerId !== current.pointerId) return;
    current.x = event.clientX;
    current.y = event.clientY;
    return position(current);
  }

  const dragging = !!preview;
  useLayoutEffect(() => {
    if (!dragging) return;
    const refresh = () => {
      if (drag.current) setPreview(position(drag.current));
    };
    window.addEventListener('scroll', refresh, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('scroll', refresh, true);
      window.removeEventListener('blur', cancel);
    };
  }, [dragging]);

  function move(button: HTMLButtonElement, id: string, target: string | -1 | 1) {
    const pending = { button };
    focus.current = pending;
    void onMove(id, target).then(saved => {
      if (!saved && focus.current === pending) focus.current = null;
    });
  }

  useLayoutEffect(() => {
    cancel();
    const button = focus.current?.button;
    focus.current = null;
    if (button?.isConnected && (document.activeElement === button || document.activeElement === document.body)) {
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: 'nearest' });
    }
  }, [order]);

  return (
    <div className="flex flex-col gap-2">
      {preferredId === undefined && (
        <div className="flex items-start gap-2 rounded-[8px] border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>{t('settings.chat.search.allDisabled')}</span>
        </div>
      )}

      <ul ref={list} className="divide-y divide-border/70 overflow-hidden rounded-[10px] border border-border bg-card">
        {engines.map((engine, index) => {
          const host = searchEngineHost(engine.urlTemplate) ?? engine.urlTemplate;
          const hint = t('settings.chat.search.reorder', [engine.name]);
          const lifted = preview?.from === index;
          return (
            <li key={engine.id} className="relative">
              {preview?.to === index && !lifted && <span aria-hidden
                className={`pointer-events-none absolute inset-x-0 z-20 h-0.5 bg-primary ${index < preview.from ? 'top-0' : 'bottom-0'}`} />}
              <div style={lifted ? { transform: `translateY(${preview.shift}px)` } : undefined}
                className={`flex min-h-13 items-center gap-1.5 px-2 ${lifted ? 'pointer-events-none relative z-10 rounded-[8px] bg-card shadow-lg opacity-95' : ''}`}>
                <button type="button" title={hint} aria-label={hint} disabled={engines.length < 2}
                  className="grid h-8 w-5 shrink-0 touch-none select-none place-items-center rounded-sm text-muted-foreground enabled:cursor-grab enabled:hover:bg-muted enabled:active:cursor-grabbing focus-visible:ring-2 focus-visible:ring-ring"
                  onPointerDown={event => start(event, index)}
                  onPointerMove={event => {
                    const next = update(event);
                    if (next) setPreview(next);
                  }}
                  onPointerUp={event => {
                    const next = update(event);
                    if (!next) return;
                    cancel();
                    if (next.to >= 0 && next.to !== next.from) move(event.currentTarget, engine.id, engines[next.to].id);
                  }}
                  onPointerCancel={cancel}
                  onLostPointerCapture={cancel}
                  onKeyDown={event => {
                    if (drag.current && event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      cancel();
                      return;
                    }
                    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                    event.preventDefault();
                    if (drag.current) return;
                    const delta = event.key === 'ArrowUp' ? -1 : 1;
                    if (engines[index + delta]) move(event.currentTarget, engine.id, delta);
                  }}>
                  <GripVertical size={16} aria-hidden />
                </button>
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-1 py-2 text-left outline-none transition-colors hover:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  onClick={() => onEdit(engine.id)}
                  aria-label={t('settings.chat.search.edit', [engine.name])}
                >
                  <span className="w-4 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground">{index + 1}</span>
                  <span className={engine.enabled ? 'min-w-0 flex-1' : 'min-w-0 flex-1 opacity-50'}>
                    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                      <span className="truncate text-sm font-medium">{engine.name}</span>
                      {engine.id === preferredId && <Tag accent>{t('settings.chat.search.preferred')}</Tag>}
                      {engine.kind === 'custom' && <Tag>{t('settings.chat.search.custom')}</Tag>}
                      {engine.modified && <Tag>{t('settings.chat.search.modified')}</Tag>}
                    </span>
                    <span className="block truncate font-mono text-[11px] text-muted-foreground">
                      {host}
                      {engine.when ? ` · ${engine.when}` : ''}
                    </span>
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                </button>

                <Switch
                  checked={engine.enabled}
                  onCheckedChange={(v) => onToggle(engine.id, v)}
                  className="shrink-0"
                  aria-label={engine.name}
                />

                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0 text-muted-foreground"
                      aria-label={t('settings.chat.search.more', [engine.name])}
                    >
                      <Ellipsis />
                    </Button>
                  </DropdownMenuTrigger>
                  <OverflowMenuContent align="end">
                    <DropdownMenuGroup>
                      <DropdownMenuItem onSelect={() => onEdit(engine.id)}>
                        <Pencil />
                        <span className="min-w-0 break-words">{t('settings.chat.search.edit', [engine.name])}</span>
                      </DropdownMenuItem>
                    </DropdownMenuGroup>
                    <DropdownMenuSeparator />
                    <DropdownMenuGroup>
                      {engine.kind === 'builtin' ? (
                        <DropdownMenuItem disabled={!engine.modified} onSelect={() => onReset(engine.id)}>
                          <RotateCcw />
                          <span className="min-w-0 break-words">{t('settings.chat.search.resetDefault', [engine.name])}</span>
                        </DropdownMenuItem>
                      ) : (
                        <DropdownMenuItem variant="destructive" onSelect={() => setPendingDelete(engine)}>
                          <Trash2 />
                          <span className="min-w-0 break-words">{t('settings.chat.search.delete', [engine.name])}</span>
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuGroup>
                  </OverflowMenuContent>
                </DropdownMenu>
              </div>
            </li>
          );
        })}
      </ul>

      <Button type="button" variant="outline" size="sm" className="w-full rounded-[8px] bg-card" onClick={onCreate}>
        <Plus className="size-3.5" />
        {t('settings.chat.search.create')}
      </Button>

      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('settings.chat.search.deleteConfirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete ? t('settings.chat.search.deleteConfirmDescription', [pendingDelete.name]) : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (pendingDelete) onDelete(pendingDelete.id);
              }}
            >
              {t('common.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
