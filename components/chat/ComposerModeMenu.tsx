import { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import '@/components/ui/action-menu.css';
import { Button } from '@/components/ui/button';
import { PopoverContent } from '@/components/ui/popover';
import { TooltipContent } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export const composerControlText = 'font-sans text-xs font-medium leading-4';

const enabledOption = 'button[data-composer-mode-option]:not(:disabled)';

export function ComposerModeMenu({ label, children, onOpenAutoFocus }: {
  label: string;
  children: ReactNode;
  onOpenAutoFocus?: ComponentProps<typeof PopoverContent>['onOpenAutoFocus'];
}) {
  return (
    <PopoverContent
      className="action-menu-surface max-h-(--radix-popover-content-available-height)"
      side="top"
      collisionPadding={8}
      aria-label={label}
      onOpenAutoFocus={onOpenAutoFocus}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          event.nativeEvent.isComposing || event.keyCode === 229 ||
          (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
        const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(enabledOption));
        if (!options.length) return;
        const current = options.indexOf(document.activeElement as HTMLButtonElement);
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        const next = current < 0 ? (direction === 1 ? 0 : options.length - 1)
          : (current + direction + options.length) % options.length;
        event.preventDefault();
        options[next].focus();
      }}
    >
      {children}
    </PopoverContent>
  );
}

export function ComposerModeOption({ icon, label, trailingIcon, compact, className, ...props }: Omit<ComponentProps<typeof Button>, 'children'> & {
  icon: ReactNode;
  label: string;
  trailingIcon?: ReactNode;
  compact?: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={cn(
        'action-menu-item h-auto w-full justify-start text-left hover:bg-accent focus-visible:bg-accent focus-visible:ring-0',
        compact ? 'whitespace-nowrap' : 'whitespace-normal',
        className,
      )}
      data-composer-mode-option
      {...props}
    >
      {icon}
      <span className={compact ? 'min-w-0 truncate' : 'min-w-0 [overflow-wrap:anywhere]'}>{label}</span>
      {trailingIcon}
    </Button>
  );
}

export function useComposerModeHintAbove() {
  const [above, setAbove] = useState(false);

  useEffect(() => {
    const query = window.matchMedia('(width < 600px)');
    const update = () => setAbove(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  return above;
}

export function ComposerModeHint({ above, offset, ...props }: Omit<
  ComponentProps<typeof TooltipContent>, 'className' | 'collisionPadding' | 'side' | 'sideOffset'
> & { above: boolean; offset: number }) {
  return (
    <TooltipContent
      side={above ? 'top' : 'right'}
      sideOffset={above ? 16 + offset : 14}
      collisionPadding={8}
      className="pointer-events-none max-w-[min(15rem,calc(100vw-1rem))] space-y-1 px-2.5 text-left text-wrap leading-snug"
      {...props}
    />
  );
}
