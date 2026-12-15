import { expect, it, vi } from 'vitest';
import { sessionListChannel } from './session-list-channel';

it('refreshes unknown live sessions once and catches arrivals during an older list request', () => {
  const postMessage = vi.fn();
  sessionListChannel.setPort({ postMessage } as unknown as chrome.runtime.Port);
  const unsubscribe = sessionListChannel.subscribeList(vi.fn());
  try {
    sessionListChannel.publishList([]);
    sessionListChannel.refreshMissing(['new']);
    expect(postMessage).toHaveBeenCalledTimes(2);
    sessionListChannel.refreshMissing(['new', 'another']);
    expect(postMessage).toHaveBeenCalledTimes(2);
    sessionListChannel.publishList([]);
    expect(postMessage).toHaveBeenCalledTimes(3);
    sessionListChannel.publishList([]);
    sessionListChannel.refreshMissing(['new', 'another']);
    expect(postMessage).toHaveBeenCalledTimes(3);
    sessionListChannel.refreshMissing([]);
    sessionListChannel.refreshMissing(['another']);
    expect(postMessage).toHaveBeenCalledTimes(4);
  } finally {
    unsubscribe();
    sessionListChannel.setPort(null);
  }
});
