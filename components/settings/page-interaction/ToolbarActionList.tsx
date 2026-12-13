import { ActionMenu, ActionGrip, actionDropProps } from './ActionControls';
import { ChevronRight, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import type { ResolvedPageAction } from '@/lib/page-actions/actions';
import { isUnrestrictedPageScope } from '@/lib/page-actions/match';
import { t } from '@/lib/i18n';

interface ToolbarActionListProps {
  /** 全部动作（含被关掉的），已按工具条顺序。 */
  actions: ResolvedPageAction[];
  onToggle: (id: string, enabled: boolean) => void;
  onMove: (id: string, delta: number) => void;
  onDelete: (id: string) => void;
  onEdit: (id: string) => void;
  onCreate: () => void;
}

export function ToolbarActionList({
  actions,
  onToggle,
  onMove,
  onDelete,
  onEdit,
  onCreate,
}: ToolbarActionListProps) {
  const move = (id: string, target: string) => {
    const from = actions.findIndex((a) => a.id === id);
    const to = actions.findIndex((a) => a.id === target);
    if (from >= 0 && to >= 0 && from !== to) onMove(id, to - from);
  };

  return (
    <div className="flex flex-col gap-2">
      <ul className="divide-y overflow-hidden rounded-md border border-border">
        {actions.map((action, index) => (
          <li
            key={action.id}
            {...actionDropProps('toolbar', action.id, move)}
            className="flex min-h-12 items-center gap-1 pl-2 pr-1"
          >
            <ActionGrip
              list="toolbar"
              id={action.id}
              label={action.label}
              previous={actions[index - 1]?.id}
              next={actions[index + 1]?.id}
              move={move}
            />
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2 rounded-sm px-2 py-2 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-[3px] focus-visible:ring-ring/50"
              onClick={() => onEdit(action.id)}
              aria-label={t('settings.pageInteraction.actions.edit', [action.label])}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{action.label}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {action.kind === 'builtin'
                    ? t('settings.pageInteraction.actions.builtin')
                    : t('settings.pageInteraction.actions.custom')}
                  {!isUnrestrictedPageScope(action.pages) && (
                    <> · {t('settings.pageInteraction.actions.pageScoped')}</>
                  )}
                </span>
              </span>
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

      <Button type="button" variant="outline" size="sm" className="w-full" onClick={onCreate}>
        <Plus className="size-3.5" />
        {t('settings.pageInteraction.actions.create')}
      </Button>
    </div>
  );
}
