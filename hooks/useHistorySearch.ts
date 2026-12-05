import { liveQuery } from 'dexie';
import { useEffect, useMemo, useState } from 'react';
import type { SessionMeta } from '@/lib/ipc/protocol';
import { findMissingSearchTerms, matchesHistoryContent, type HistoryScope } from '@/lib/agent/history-search';

export function useHistorySearch(sessions: SessionMeta[], query: string, active: boolean, scope: HistoryScope) {
  const searchCandidates = useMemo(() => {
    if (!active || !query) return [];
    const terms = query.split(' ');
    return sessions.map(({ id, title }) => ({ id, missing: findMissingSearchTerms(title, terms) }));
  }, [active, query, sessions]);
  const [contentSearch, setContentSearch] = useState<{
    candidates: typeof searchCandidates;
    matches: Set<string>;
    incomplete: boolean;
  } | null>(null);
  const currentSearch = contentSearch?.candidates === searchCandidates ? contentSearch : null;
  const searching = !currentSearch && searchCandidates.some(({ missing }) => missing.length > 0);

  useEffect(() => {
    if (!active || !query) {
      setContentSearch(null);
      return;
    }
    const pending = searchCandidates.filter(({ missing }) => missing.length > 0);
    if (!pending.length) return;

    let cancelled = false;
    let subscription: { unsubscribe(): void } | undefined;
    const scan = async () => {
      const matches = new Set<string>();
      let incomplete = false;
      for (let i = 0; i < pending.length && !cancelled; i += 4) {
        const batch = pending.slice(i, i + 4);
        const results = await Promise.allSettled(batch.map(({ id, missing }) => matchesHistoryContent(id, missing, scope)));
        results.forEach((result, index) => {
          if (result.status === 'rejected') incomplete = true;
          else if (result.value) matches.add(batch[index].id);
        });
      }
      return { candidates: searchCandidates, matches, incomplete };
    };
    const timer = window.setTimeout(() => {
      subscription = liveQuery(scan).subscribe({
        next: setContentSearch,
        error: () => setContentSearch({ candidates: searchCandidates, matches: new Set(), incomplete: true }),
      });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      subscription?.unsubscribe();
    };
  }, [active, query, searchCandidates, scope]);

  const matchingIds = useMemo(() => {
    const ids = new Set(currentSearch?.matches);
    for (const { id, missing } of searchCandidates) {
      if (!missing.length) ids.add(id);
    }
    return ids;
  }, [currentSearch, searchCandidates]);
  return { matchingIds, searching, incomplete: currentSearch?.incomplete ?? false };
}
