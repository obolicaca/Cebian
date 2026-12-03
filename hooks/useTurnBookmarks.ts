import { liveQuery } from 'dexie';
import { useCallback, useEffect, useState } from 'react';
import { getTurnBookmarks } from '@/lib/persistence/db';
import { SET_TURN_BOOKMARK } from '@/lib/ipc/turn-bookmark';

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
    const reply = await chrome.runtime.sendMessage({ type: SET_TURN_BOOKMARK, sessionId, entryId, value });
    if (!reply?.ok) throw new Error(reply?.error ?? 'Could not save turn bookmark.');
  }, [sessionId]);

  return { bookmarks: snapshot && snapshot.sessionId === sessionId ? snapshot.bookmarks : EMPTY, setBookmarked };
}

export { useTurnBookmarks };
