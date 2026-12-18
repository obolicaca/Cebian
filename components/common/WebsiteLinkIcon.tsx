import { Globe } from 'lucide-react';
import { useEffect, useState } from 'react';
import { faviconToneClass, useFaviconTone } from '@/lib/ui/favicon-tone';
import { cn } from '@/lib/utils';

const CACHE_SIZE = 160;
const cachedLookups = new Map<string, Promise<string | undefined>>();
let browserDefaultIcon: Promise<Uint8Array | undefined> | undefined;

function faviconUrl(pageUrl: string): string {
  const url = new URL(chrome.runtime.getURL('/_favicon/'));
  url.searchParams.set('pageUrl', pageUrl);
  url.searchParams.set('size', '32');
  return url.href;
}

async function iconBytes(url: string): Promise<Uint8Array | undefined> {
  try {
    const response = await fetch(url);
    if (response.ok) return new Uint8Array(await response.arrayBuffer());
  } catch {
    // _favicon is unavailable on some browser targets.
  }
}

function findCachedIcon(pageUrl: string): Promise<string | undefined> {
  const cached = cachedLookups.get(pageUrl);
  if (cached) return cached;
  if (cachedLookups.size >= CACHE_SIZE) {
    const oldest = cachedLookups.keys().next().value;
    if (oldest !== undefined) cachedLookups.delete(oldest);
  }
  const src = faviconUrl(pageUrl);
  // Chromium returns its generic icon as a successful response on cache misses.
  browserDefaultIcon ??= iconBytes(faviconUrl('https://cebian-favicon-placeholder.invalid/'));
  const lookup = Promise.all([browserDefaultIcon, iconBytes(src)]).then(([generic, icon]) => {
    if (!icon?.length || (generic?.length === icon.length && icon.every((byte, i) => byte === generic[i]))) return;
    return src;
  });
  cachedLookups.set(pageUrl, lookup);
  // A page visited later can acquire a favicon during the same side-panel session.
  void lookup.then(icon => {
    if (!icon && cachedLookups.get(pageUrl) === lookup) cachedLookups.delete(pageUrl);
  });
  return lookup;
}

export function WebsiteLinkIcon({ href, enabled }: { href: string; enabled: boolean }) {
  const [src, setSrc] = useState<string>();
  const [tone, onIconLoad] = useFaviconTone(src);

  useEffect(() => {
    if (!enabled) return;
    const page = new URL(href);
    page.hash = '';
    let active = true;
    void findCachedIcon(page.href)
      .then(icon => icon ?? (page.href === page.origin + '/' ? undefined : findCachedIcon(page.origin + '/')))
      .then(icon => {
        if (active) setSrc(icon);
      });
    return () => { active = false; };
  }, [href, enabled]);

  return (
    <span aria-hidden="true" data-copy-ignore className="inline-flex size-[1em] shrink-0 items-center justify-center">
      {enabled && src
        ? <img key={src} src={src} alt="" className={cn('size-full rounded-sm object-contain', faviconToneClass(tone))} onLoad={event => onIconLoad(event.currentTarget)} onError={() => setSrc(undefined)} />
        : <Globe className="size-full" strokeWidth={1.7} />}
    </span>
  );
}
