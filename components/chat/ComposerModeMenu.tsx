import type { ComponentProps, ReactNode } from 'react';
import { useChatAppearance } from '@/hooks/useChatAppearance';
import { chatAppearanceStyle } from '@/lib/ui/chat-appearance';
import { Button } from '@/components/ui/button';
import { PopoverContent } from '@/components/ui/popover';

export function ComposerModeMenu({ label, children }: { label: string; children: ReactNode }) {
  const appearance = useChatAppearance();

  return (
    <PopoverContent
      style={appearance ? chatAppearanceStyle(appearance) : undefined}
      className="w-48 max-w-[calc(100vw-1rem)] max-h-(--radix-popover-content-available-height) overflow-y-auto p-2 [&:lang(zh)]:w-[8.25rem]"
      side="top"
      collisionPadding={8}
      aria-label={label}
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
      className="flex h-auto min-h-8 w-full justify-start gap-2 py-1 text-left whitespace-normal"
      {...props}
    >
      {icon}
      <span className="chat-menu-text min-w-0 [overflow-wrap:anywhere]">{label}</span>
    </Button>
  );
}
