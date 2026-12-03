import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { useTurnBookmarks } from '@/hooks/useTurnBookmarks';
import { sessionListChannel } from '@/lib/agent/session-list-channel';
import { getTurnBookmarks } from '@/lib/persistence/db';

vi.mock('@/lib/persistence/db', () => ({ getTurnBookmarks: vi.fn(async () => []) }));

function readHook(sessionId: string | null | undefined) {
  let api!: ReturnType<typeof useTurnBookmarks>;
  function Probe() {
    api = useTurnBookmarks(sessionId);
    return null;
  }
  renderToString(createElement(Probe));
  return api;
}

function openPort() {
  const postMessage = vi.fn();
  sessionListChannel.setPort({ postMessage } as unknown as chrome.runtime.Port);
  return postMessage;
}

afterEach(() => {
  sessionListChannel.setPort(null);
  vi.mocked(getTurnBookmarks).mockReset();
  vi.mocked(getTurnBookmarks).mockResolvedValue([]);
});

it('ignores unpersisted turns and missing sessions', async () => {
  const postMessage = openPort();
  for (const session of [null, undefined]) {
    const api = readHook(session);
    expect(api.bookmarks.size).toBe(0);
    await api.setBookmarked('entry', true);
  }
  await readHook('session').setBookmarked('', true);
  expect(postMessage).not.toHaveBeenCalled();
});

it('waits for the background write and reports a failed save', async () => {
  const postMessage = openPort();
  const api = readHook('session');
  const save = api.setBookmarked('entry', true);
  expect(postMessage).toHaveBeenCalledWith({
    type: 'set_turn_bookmark', requestId: expect.any(String), sessionId: 'session', entryId: 'entry', value: true,
  });
  sessionListChannel.publishTurnBookmarkResult(postMessage.mock.calls[0][0].requestId);
  await expect(save).resolves.toBeUndefined();

  const remove = api.setBookmarked('entry', false);
  sessionListChannel.publishTurnBookmarkResult(postMessage.mock.calls[1][0].requestId, 'Conversation no longer exists.');
  await expect(remove).rejects.toThrow('Conversation no longer exists.');
});

it('releases a pending bookmark write if the chat connection closes', async () => {
  openPort();
  const save = readHook('session').setBookmarked('entry', true);
  sessionListChannel.setPort(null);
  await expect(save).rejects.toThrow('Background connection lost.');
});

it('accepts a persisted update when the port closes before acknowledging it', async () => {
  openPort();
  vi.mocked(getTurnBookmarks).mockResolvedValue(['entry']);
  const save = readHook('session').setBookmarked('entry', true);
  sessionListChannel.setPort(null);
  await expect(save).resolves.toBeUndefined();
  expect(getTurnBookmarks).toHaveBeenCalledWith('session');
});
