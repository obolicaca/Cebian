import { useState, type DragEvent } from 'react';
import { Switch } from '@/components/ui/switch';
import { ChevronRight, Plus, Ellipsis, GripVertical, Pencil, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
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

type Move = (from: string, to: string) => void;

function actionDropProps(list: 'ball' | 'toolbar', target: string, move: Move) {
  const type = 'application/x-cebian-' + list;
  return {
    onDragOver(e: DragEvent) {
      if (!e.dataTransfer.types.includes(type)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    },
    onDrop(e: DragEvent) {
      const id = e.dataTransfer.getData(type);
      if (!id || id === target) return;
      e.preventDefault();
      move(id, target);
    },
  };
}

function ActionGrip({
  list,
  id,
  label,
  previous,
  next,
  move,
}: {
  list: 'ball' | 'toolbar';
  id: string;
  label: string;
  previous?: string;
  next?: string;
  move: Move;
}) {
  const hint = t('settings.pageInteraction.actions.reorder', [label]);
  return (
    <button
      type="button"
      draggable
      title={hint}
      aria-label={hint}
      className="flex size-6 shrink-0 cursor-grab items-center justify-center rounded-sm text-muted-foreground hover:bg-muted active:cursor-grabbing"
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('application/x-cebian-' + list, id);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        const target = e.key === 'ArrowUp' ? previous : next;
        if (target) move(id, target);
      }}
    >
      <GripVertical size={16} aria-hidden />
    </button>
  );
}

function ActionMenu({
  label,
  onEdit,
  onDelete,
}: {
  label: string;
  onEdit: () => void;
  onDelete?: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 shrink-0 text-muted-foreground"
            aria-label={t('settings.pageInteraction.actions.more', [label])}
          >
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <OverflowMenuContent align="end">
          <DropdownMenuGroup>
            <DropdownMenuItem onSelect={() => onEdit()}>
              <Pencil />
              <span className="min-w-0 break-words">{t('settings.pageInteraction.actions.edit', [label])}</span>
            </DropdownMenuItem>
          </DropdownMenuGroup>
          {onDelete && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuItem variant="destructive" onSelect={() => setConfirm(true)}>
                  <Trash2 />
                  <span className="min-w-0 break-words">
                    {t('settings.pageInteraction.actions.delete', [label])}
                  </span>
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </>
          )}
        </OverflowMenuContent>
      </DropdownMenu>

      {onDelete && (
        <AlertDialog open={confirm} onOpenChange={setConfirm}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t('settings.pageInteraction.actions.deleteConfirmTitle')}</AlertDialogTitle>
              <AlertDialogDescription>
                {t('settings.pageInteraction.actions.deleteConfirmDescription', [label])}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={onDelete}>
                {t('common.delete')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
}

export function shortcutLabel(key: string) {
  return key.replace(/ $/, 'Space');
}

export function ActionList({ list, actions, move, onToggle, onEdit, onDelete, onCreate }: {
  list: 'ball' | 'toolbar';
  actions: {
    id: string;
    label: string;
    kind: 'builtin' | 'custom';
    enabled: boolean;
    restricted: boolean;
    summary?: string;
    shortcut?: string;
  }[];
  move: Move;
  onToggle: (id: string, enabled: boolean) => void;
  onEdit: (id: string) => void;
  onDelete: (id: string) => void;
  onCreate: () => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <ul className="divide-y divide-border/70 overflow-hidden rounded-[10px] border border-border bg-card">
        {actions.map((action, index) => (
          <li
            key={action.id}
            {...actionDropProps(list, action.id, move)}
            className="flex min-h-13 items-center gap-1.5 pl-2.5 pr-1.5"
          >
            <ActionGrip
              list={list}
              id={action.id}
              label={action.label}
              previous={actions[index - 1]?.id}
              next={actions[index + 1]?.id}
              move={move}
            />
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2 rounded-sm px-2 py-2 text-left outline-none transition-colors hover:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/50"
              onClick={() => onEdit(action.id)}
              aria-label={t('settings.pageInteraction.actions.edit', [action.label])}
              aria-description={action.shortcut ? shortcutLabel(action.shortcut) : undefined}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{action.label}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {action.summary ?? (action.kind === 'builtin'
                    ? t('settings.pageInteraction.actions.builtin')
                    : t('settings.pageInteraction.actions.custom'))}
                  {action.restricted && (
                    <> · {t('settings.pageInteraction.actions.pageScoped')}</>
                  )}
                </span>
              </span>
              {action.shortcut && (
                <kbd className="shrink-0 rounded-[5px] border border-border bg-muted px-1.5 py-0.5 font-sans text-[11px] font-medium text-muted-foreground">
                  {shortcutLabel(action.shortcut)}
                </kbd>
              )}
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>

            <Switch
              checked={action.enabled}
              onCheckedChange={(v) => onToggle(action.id, v)}
              className="shrink-0"
              aria-label={action.label}
            />

            <ActionMenu
              label={action.label}
              onEdit={() => onEdit(action.id)}
              onDelete={action.kind === 'custom' ? () => onDelete(action.id) : undefined}
            />
          </li>
        ))}
      </ul>

      <Button type="button" variant="outline" size="sm" className="w-full rounded-[8px] bg-card" onClick={onCreate}>
        <Plus className="size-3.5" />
        {t('settings.pageInteraction.actions.create')}
      </Button>
    </div>
  );
}
