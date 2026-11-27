import { useEffect, useRef, useState } from 'react';
import { Copy, Check, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { copyText, type CopiedChatReferences } from '@/lib/ui/clipboard';
import { t } from '@/lib/i18n';

/**
 * Icon-only copy button with a brief check-mark confirmation swap.
 * Uses `copyText({ silent: true })` because the icon swap *is* the feedback —
 * a toast on top would be noisy for an inline action.
 */
export function CopyButton({ text, references, label, icon: Icon = Copy }: {
  text: string | (() => string); references?: CopiedChatReferences; label?: string; icon?: LucideIcon;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clear any pending timer on unmount to avoid a state update after unmount.
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  async function onClick() {
    const ok = await copyText(typeof text === 'function' ? text() : text, { silent: true, references });
    if (!ok) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    setCopied(true);
    timerRef.current = setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1500);
  }

  const displayLabel = copied ? t('common.copied') : label ?? t('common.copy');

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground hover:text-foreground"
          onClick={onClick}
          aria-label={displayLabel}
        >
          {copied ? <Check className="size-3.5" /> : <Icon className="size-3.5" />}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{displayLabel}</TooltipContent>
    </Tooltip>
  );
}
