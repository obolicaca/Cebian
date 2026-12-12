import { Globe } from 'lucide-react';
import { cn } from '@/lib/utils';

export function TabIdentity({ icon, title, domain, domainClassName }: { icon?: string; title: string; domain: string; domainClassName?: string }) {
  return <>
    <span aria-hidden="true" className="relative size-4 shrink-0">
      {icon && <img key={icon} src={icon} alt="" referrerPolicy="no-referrer" className="peer size-4 rounded-sm object-contain"
        onError={event => { event.currentTarget.hidden = true; }} />}
      <Globe className="absolute inset-0 size-4 text-muted-foreground peer-[:not([hidden])]:hidden" />
    </span>
    <span className="min-w-0 flex-1 truncate">{title}</span>
    <span className={cn('max-w-[40%] truncate text-[0.85em] text-muted-foreground', domainClassName)}>{domain}</span>
  </>;
}
