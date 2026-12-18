import { useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import { showConfirm } from '@/lib/ui/dialog';

export function ComposerDisclosure({ title, detail, marker, defaultExpanded, onExpand, children, itemKeys, dismissTitle, dismissDescription }: {
  defaultExpanded?: boolean;
  marker?: ReactNode;
  title: string; detail?: string; onExpand?: (expanded: boolean) => void; children: ReactNode;
  itemKeys: readonly string[]; dismissTitle: string; dismissDescription: string;
}) {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>();
  if (dismissed) {
    if (itemKeys.every(key => dismissed.has(key))) return null;
    setDismissed(undefined);
  }

  async function dismiss() {
    const snapshot = new Set(itemKeys);
    if (await showConfirm({ title: dismissTitle, description: dismissDescription, confirmText: t('chat.composer.hideDisclosure') })) {
      setDismissed(snapshot);
      onExpand?.(false);
    }
  }

  return <Accordion data-composer-disclosure="" type="single" collapsible defaultValue={defaultExpanded ? 'list' : undefined}
    onValueChange={value => onExpand?.(Boolean(value))}
    className="@container/composer-disclosure mb-1.5 overflow-hidden rounded-lg border border-border/85 bg-card">
    <AccordionItem value="list">
      {/* Match the row action center: 3px list padding + 7px row padding + 11px button radius = 21px (9px + 12px). */}
      <div className="group flex h-[25px] min-w-0 bg-muted/55 pr-[9px] transition-colors hover:bg-accent/55 focus-within:bg-accent/40 [&>h3]:min-w-0 [&>h3]:flex-1">
        <AccordionTrigger title={detail}
          className="min-w-0 cursor-pointer items-center justify-start gap-1.5 rounded-none ps-2 pe-2 py-0 text-xs text-foreground/85 hover:no-underline [&>svg]:order-first [&>svg]:size-3.5 [&>svg]:translate-y-0 [&>svg]:-rotate-90 [&>svg]:text-muted-foreground [&[data-state=open]>svg]:rotate-0">
          <span className="min-w-0 truncate">{title}</span>
          {detail && <span className="min-w-0 flex-1 truncate text-right text-[11px] font-normal text-muted-foreground @max-[12.5rem]/composer-disclosure:hidden">{detail}</span>}
          {marker && <span className="flex shrink-0 empty:hidden [[data-state=open]>&]:hidden">{marker}</span>}
        </AccordionTrigger>
        <Button type="button" variant="ghost" size="icon-xs"
          className="h-[22px] w-6 shrink-0 self-center text-muted-foreground opacity-75 group-hover:opacity-100 group-hover:text-foreground/85 group-focus-within:opacity-100 hover:bg-background/80 hover:text-foreground dark:hover:bg-background/50"
          aria-label={dismissTitle} title={dismissTitle} onClick={() => void dismiss()}>
          <X className="size-[13px]" aria-hidden="true" />
        </Button>
      </div>
      <AccordionContent className="space-y-0.5 border-t border-border/60 p-[3px]">{children}</AccordionContent>
    </AccordionItem>
  </Accordion>;
}
