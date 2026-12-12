import { useEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { Ellipsis } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuTrigger, OverflowMenuContent } from '@/components/ui/dropdown-menu';

export function ResponsiveOverflowMenu({ label, triggerClassName, fallbackRef, onCloseAutoFocus, children }: {
  label: string;
  triggerClassName: string;
  fallbackRef: RefObject<HTMLElement | null>;
  onCloseAutoFocus?: ComponentProps<typeof OverflowMenuContent>['onCloseAutoFocus'];
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const trigger = triggerRef.current;
    if (!open || !trigger) return;
    const observer = new ResizeObserver(() => {
      if (!trigger.getClientRects().length) setOpen(false);
    });
    observer.observe(trigger);
    return () => observer.disconnect();
  }, [open]);

  return <DropdownMenu open={open} onOpenChange={setOpen}>
    <DropdownMenuTrigger asChild>
      <Button ref={triggerRef} type="button" variant="ghost" size="icon-xs" className={triggerClassName}
        aria-label={label} title={label}>
        <Ellipsis className="size-4" />
      </Button>
    </DropdownMenuTrigger>
    <OverflowMenuContent align="end" onCloseAutoFocus={event => {
      onCloseAutoFocus?.(event);
      if (!event.defaultPrevented && !triggerRef.current?.getClientRects().length) {
        event.preventDefault();
        fallbackRef.current?.focus();
      }
    }}>
      {children}
    </OverflowMenuContent>
  </DropdownMenu>;
}
