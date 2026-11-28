import type { ReactNode } from 'react';
import { PopoverContent } from '@/components/ui/popover';

export function ComposerModeMenu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <PopoverContent
      className="w-48 max-w-[calc(100vw-1rem)] p-2 [&:lang(zh)]:w-[8.25rem]"
      align="start"
      side="top"
      aria-label={label}
    >
      {children}
    </PopoverContent>
  );
}
