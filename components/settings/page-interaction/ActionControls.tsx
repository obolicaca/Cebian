import { useState, type DragEvent } from 'react';
import { Ellipsis, GripVertical, Pencil, Trash2 } from 'lucide-react';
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

export function actionDropProps(list: 'ball' | 'toolbar', target: string, move: Move) {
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

export function ActionGrip({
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

export function ActionMenu({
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
