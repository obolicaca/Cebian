import { Bookmark, Ellipsis, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuItem, DropdownMenuTrigger, OverflowMenuContent } from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { t } from '@/lib/i18n';

interface MessageActionsProps {
  onFavorite?: () => void;
  onDelete?: () => void;
}

function MessageActions({ onFavorite, onDelete }: MessageActionsProps) {
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="size-7 text-muted-foreground hover:text-foreground"
              aria-label={t('common.moreActions')}>
              <Ellipsis className="size-4" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{t('common.moreActions')}</TooltipContent>
      </Tooltip>
      <OverflowMenuContent align="end">
        {onFavorite && <DropdownMenuItem onSelect={onFavorite}>
          <Bookmark />{t('vfs.library.favorite')}
        </DropdownMenuItem>}
        {onDelete && <DropdownMenuItem variant="destructive" onSelect={onDelete}>
          <Trash2 />{t('common.delete')}
        </DropdownMenuItem>}
      </OverflowMenuContent>
    </DropdownMenu>
  );
}

export { MessageActions };
