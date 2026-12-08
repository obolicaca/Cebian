import { Globe } from 'lucide-react';

export function TabIdentity({ icon, title, domain }: { icon?: string; title: string; domain: string }) {
  return <>
    <span aria-hidden="true" className="relative size-4 shrink-0">
      {icon && <img key={icon} src={icon} alt="" referrerPolicy="no-referrer" className="peer size-4 rounded-sm object-contain"
        onError={event => { event.currentTarget.hidden = true; }} />}
      <Globe className="absolute inset-0 size-4 text-muted-foreground peer-[:not([hidden])]:hidden" />
    </span>
    <span className="min-w-0 flex-1 truncate">{title}</span>
    <span className="max-w-[40%] truncate text-[0.85em] text-muted-foreground">{domain}</span>
  </>;
}
