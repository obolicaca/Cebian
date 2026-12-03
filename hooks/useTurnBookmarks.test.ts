import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { useTurnBookmarks } from '@/hooks/useTurnBookmarks';

function readHook(sessionId: string | null | undefined) {
  let api!: ReturnType<typeof useTurnBookmarks>;
  function Probe() {
    api = useTurnBookmarks(sessionId);
    return null;
  }
  renderToString(createElement(Probe));
  return api;
}

it('ignores unpersisted turns and missing sessions', async () => {
  const sendMessage = vi.fn();
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  try {
    for (const session of [null, undefined]) {
      const api = readHook(session);
      expect(api.bookmarks.size).toBe(0);
      await api.setBookmarked('entry', true);
    }
    await readHook('session').setBookmarked('', true);
    expect(sendMessage).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('waits for the background write and reports a failed save', async () => {
  const sendMessage = vi.fn()
    .mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ok: false, error: 'Conversation no longer exists.' });
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  try {
    const api = readHook('session');
    await api.setBookmarked('entry', true);
    expect(sendMessage).toHaveBeenCalledWith({
      type: 'set_turn_bookmark', sessionId: 'session', entryId: 'entry', value: true,
    });
    await expect(api.setBookmarked('entry', false)).rejects.toThrow('Conversation no longer exists.');
  } finally {
    vi.unstubAllGlobals();
  }
});
