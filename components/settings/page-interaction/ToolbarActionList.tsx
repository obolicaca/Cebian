import { ActionList } from './ActionControls';
import type { ResolvedPageAction } from '@/lib/page-actions/actions';
import { isUnrestrictedPageScope } from '@/lib/page-actions/match';

interface ToolbarActionListProps {
  /** 全部动作（含被关掉的），已按工具条顺序。 */
  actions: ResolvedPageAction[];
  translationSummary: string;
  searchSummary: string;
  onToggle: (id: string, enabled: boolean) => void;
  onMove: (id: string, delta: number) => void;
  onDelete: (id: string) => void;
  onEdit: (id: string) => void;
  onCreate: () => void;
}

export function ToolbarActionList({
  actions,
  translationSummary,
  searchSummary,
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

  return <ActionList
    list="toolbar"
    actions={actions.map(action => ({
      ...action,
      summary: action.id === 'translate' ? translationSummary : action.id === 'search' ? searchSummary : undefined,
      restricted: !isUnrestrictedPageScope(action.pages),
    }))}
    move={move}
    onEdit={onEdit}
    onToggle={onToggle}
    onDelete={onDelete}
    onCreate={onCreate}
  />;
}
