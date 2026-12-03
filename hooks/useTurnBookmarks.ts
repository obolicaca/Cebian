import { liveQuery } from 'dexie';
import { useCallback, useEffect, useState } from 'react';
import { getTurnBookmarks } from '@/lib/persistence/db';
import { sessionListChannel, TurnBookmarkUnconfirmed } from '@/lib/agent/session-list-channel';

const EMPTY: ReadonlySet<string> = new Set();

function useTurnBookmarks(sessionId: string | null | undefined) {
  const [snapshot, setSnapshot] = useState<{ sessionId: string; bookmarks: ReadonlySet<string> }>();

  useEffect(() => {
    if (!sessionId) return;
    const subscription = liveQuery(() => getTurnBookmarks(sessionId)).subscribe({
      next: entries => setSnapshot({ sessionId, bookmarks: new Set(entries) }),
      error: error => console.warn('[turn-bookmarks] Could not read bookmarks', error),
    });
    return () => subscription.unsubscribe();
  }, [sessionId]);

  const setBookmarked = useCallback(async (entryId: string, value: boolean): Promise<void> => {
    if (!sessionId || !entryId) return;
    try {
      await sessionListChannel.setTurnBookmark(sessionId, entryId, value);
    } catch (error) {
      if (!(error instanceof TurnBookmarkUnconfirmed)) throw error;
      const stored = await getTurnBookmarks(sessionId).catch(() => null);
      if (stored?.includes(entryId) !== value) throw error;
    }
  }, [sessionId]);

  return { bookmarks: snapshot && snapshot.sessionId === sessionId ? snapshot.bookmarks : EMPTY, setBookmarked };
}

export { useTurnBookmarks };
