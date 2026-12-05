import { Maximize2, Minimize2, Moon, Sun, SunMoon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { t } from '@/lib/i18n';
import type { ThemePreference } from '@/lib/persistence/storage';

export interface HeaderDisplayActionsProps {
  theme: ThemePreference;
  onToggleTheme: () => void;
  onExpand?: () => void;
  expanded: boolean;
}

export function HeaderDisplayActions({ theme, onToggleTheme, onExpand, expanded }: HeaderDisplayActionsProps) {
  const expandLabel = t(expanded ? 'common.returnToSidePanel' : 'common.expandChat');
  const themeLabel = t('common.toggleTheme');
  return (
    <>
      {onExpand && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-xs" aria-label={expandLabel} onClick={onExpand}>
              {expanded ? <Minimize2 className="size-4.5" /> : <Maximize2 className="size-4.5" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{expandLabel}</TooltipContent>
        </Tooltip>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon-xs" aria-label={themeLabel} onClick={onToggleTheme}>
            {theme === 'system' ? <SunMoon className="size-4.5" /> : theme === 'dark' ? <Moon className="size-4.5" /> : <Sun className="size-4.5" />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{themeLabel}</TooltipContent>
      </Tooltip>
    </>
  );
}
