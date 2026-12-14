import { Check, ChevronDown } from 'lucide-react';
import { DropdownMenu as Menu } from 'radix-ui';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { Service } from '@/lib/page-actions/ball';
import { serviceName, translationGroups, ServiceMark } from '@/components/common/TranslationServices';
import { label } from '@/lib/page-actions/ball-labels';
import { cn } from '@/lib/utils';

export function TranslationServicePicker({
  value,
  onChange,
}: {
  value: Service;
  onChange: (service: Service) => void;
}) {
  const current = serviceName(value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`${label('service')} · ${current}`}
        className="flex min-h-9 max-w-full items-center gap-2 rounded-lg border border-input px-3 text-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring [&[data-state=open]>svg]:rotate-180"
      >
        {current}
        <ChevronDown className="size-4 shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={6}
        collisionPadding={8}
        className="w-[338px] max-w-[calc(100vw-16px)] overscroll-contain rounded-[14px] p-2.5 shadow-lg"
      >
        <Menu.RadioGroup value={value}>
          {translationGroups.map(({key, options, paired}) => {
            const heading = label(key);
            return (
              <Menu.Group key={key} aria-label={heading} className="not-first:mt-2 not-first:border-t not-first:pt-1">
                <Menu.Label className="mx-1.5 my-2 text-xs font-medium text-muted-foreground">
                  {heading}
                </Menu.Label>
                <div className={cn('grid', paired && 'grid-cols-2 gap-1')}>
                  {options.map((service) => {
                    const name = label(service);
                    return (
                      <Menu.RadioItem
                        key={service}
                        value={service}
                        textValue={name}
                        onSelect={() => onChange(service)}
                        className={cn(
                          'flex min-h-[38px] min-w-0 cursor-pointer items-center gap-1.5 rounded-lg p-1.5 text-[13px] leading-[18px] outline-none select-none',
                          paired && 'bg-muted/55',
                          'data-highlighted:bg-muted focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring',
                          'data-[state=checked]:bg-primary/10 data-[state=checked]:font-medium data-[state=checked]:text-primary data-[state=checked]:ring-1 data-[state=checked]:ring-primary/45 data-[state=checked]:ring-inset',
                        )}
                      >
                        <ServiceMark service={service} className="grid size-[22px] shrink-0 place-items-center rounded-md border border-black/5 bg-white font-semibold" />
                        <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
                        <Menu.ItemIndicator className="ml-auto shrink-0">
                          <Check className="size-3.5" />
                        </Menu.ItemIndicator>
                      </Menu.RadioItem>
                    );
                  })}
                </div>
              </Menu.Group>
            );
          })}
        </Menu.RadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
