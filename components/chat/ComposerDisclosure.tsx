import type { ReactNode } from 'react';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';

export function ComposerDisclosure({ title, detail, onExpand, children }: {
  title: string; detail?: string; onExpand?: (expanded: boolean) => void; children: ReactNode;
}) {
  return <Accordion data-composer-disclosure="" type="single" collapsible onValueChange={value => onExpand?.(Boolean(value))}
    className="mb-1.5 overflow-hidden rounded-lg border border-border bg-muted/20">
    <AccordionItem value="list">
      <AccordionTrigger className="items-center justify-end gap-2 px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:no-underline [&>svg]:order-first [&>svg]:size-3.5 [&>svg]:translate-y-0 [&>svg]:-rotate-90 [&[data-state=open]>svg]:rotate-0">
        <span className="shrink-0">{title}</span><span className="flex-1 truncate text-right font-normal">{detail}</span>
      </AccordionTrigger>
      <AccordionContent className="space-y-1 border-t border-border p-1">{children}</AccordionContent>
    </AccordionItem>
  </Accordion>;
}
