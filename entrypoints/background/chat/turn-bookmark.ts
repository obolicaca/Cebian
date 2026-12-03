import { isExtensionPageSender } from '@/lib/ipc/sender';
import { SET_TURN_BOOKMARK } from '@/lib/ipc/turn-bookmark';
import { setTurnBookmarked } from '@/lib/persistence/db';

function registerTurnBookmarkHandler(): void {
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg?.type !== SET_TURN_BOOKMARK) return false;
    const { sessionId, entryId, value } = msg;
    if (!isExtensionPageSender(sender) || typeof sessionId !== 'string' || !sessionId ||
        typeof entryId !== 'string' || !entryId || typeof value !== 'boolean') {
      respond({ ok: false, error: 'Invalid turn bookmark request.' });
      return false;
    }
    void setTurnBookmarked(sessionId, entryId, value).then(
      () => respond({ ok: true }),
      error => respond({ ok: false, error: String(error) }),
    );
    return true;
  });
}

export { registerTurnBookmarkHandler };
