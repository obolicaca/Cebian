import type { ComponentProps, ReactNode } from 'react';
import { useChatAppearance } from '@/hooks/useChatAppearance';
import { chatAppearanceStyle } from '@/lib/ui/chat-appearance';
import { Button } from '@/components/ui/button';
import { PopoverContent } from '@/components/ui/popover';

const enabledOption = 'button[data-composer-mode-option]:not(:disabled)';

export function ComposerModeMenu({ label, children }: { label: string; children: ReactNode }) {
  const appearance = useChatAppearance();

  return (
    <PopoverContent
      style={appearance ? chatAppearanceStyle(appearance) : undefined}
      className="w-48 max-w-[calc(100vw-1rem)] max-h-(--radix-popover-content-available-height) overflow-y-auto p-2 [&:lang(zh)]:w-[8.25rem]"
      side="top"
      collisionPadding={8}
      aria-label={label}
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

export function ComposerModeOption({ icon, label, ...props }: Omit<ComponentProps<typeof Button>, 'children'> & {
  icon: ReactNode;
  label: string;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="flex h-auto min-h-8 w-full justify-start gap-2 py-1 text-left whitespace-normal hover:bg-accent/50 focus-visible:bg-accent focus-visible:ring-0 focus-visible:hover:bg-accent"
      data-composer-mode-option
      {...props}
    >
      {icon}
      <span className="chat-menu-text min-w-0 [overflow-wrap:anywhere]">{label}</span>
    </Button>
  );
}
