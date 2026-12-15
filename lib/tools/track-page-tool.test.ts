import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { taskActivity } from '@/lib/agent/task-activity';
import { trackPageTool } from './track-page-tool';
import { readPageTool } from './read-page';
import { tabTool } from './tab';

function event<Args extends unknown[]>() {
  const listeners = new Set<(...args: Args) => void>();
  return {
    addListener: (listener: (...args: Args) => void) => listeners.add(listener),
    removeListener: (listener: (...args: Args) => void) => listeners.delete(listener),
    emit: (...args: Args) => listeners.forEach(listener => listener(...args)),
  };
}

it.each(['complete', 'failed', 'cancelled', 'closed'])('tracks a slow reload until %s', async outcome => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const onUpdated = event<[number, { status: string }, { status: string }]>();
  const onRemoved = event<[number]>();
  const onErrorOccurred = event<[{ tabId: number; frameId: number; error: string }]>();
  const tab = { id: 7, url: 'https://example.org/', status: 'complete' };
  const reload = vi.fn(async () => {
    onUpdated.emit(7, { status: 'complete' }, tab);
  });
  vi.stubGlobal('chrome', {
    tabs: { get: async () => tab, reload, onUpdated, onRemoved }, webNavigation: { onErrorOccurred },
  });
  const run = taskActivity.start('reload');
  const controller = new AbortController();
  try {
    const result = trackPageTool('reload', tabTool).execute('reload', { action: 'reload', tabId: 7 }, controller.signal);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(3000);
    expect(taskActivity.snapshot()[0].tabs).toEqual([7]);
    tab.status = 'loading';
    onUpdated.emit(7, { status: 'loading' }, tab);
    onUpdated.emit(8, { status: 'complete' }, tab);
    onErrorOccurred.emit({ tabId: 7, frameId: 2, error: 'frame' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(taskActivity.snapshot()[0].tabs).toEqual([7]);
    if (outcome === 'complete') {
      onUpdated.emit(7, { status: 'complete' }, tab);
      await expect(result).resolves.toBeDefined();
      await vi.advanceTimersByTimeAsync(500);
      expect(taskActivity.snapshot()[0].tabs).toEqual([]);
    } else {
      if (outcome === 'cancelled') controller.abort();
      if (outcome === 'closed') onRemoved.emit(7);
      if (outcome === 'failed') onErrorOccurred.emit({ tabId: 7, frameId: 0, error: 'net::ERR_FAILED' });
      await expect(result).rejects.toThrow();
      expect(taskActivity.snapshot()[0].tabs).toEqual([]);
    }
  } finally {
    run.end();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('tracks only the executing tab even when two tabs share a URL', async () => {
  vi.stubGlobal('chrome', { tabs: { get: async (id: number) => ({ id, url: 'https://example.org/' }) } });
  const run = taskActivity.start('session');
  try {
    const tool = trackPageTool('session', {
      ...readPageTool,
      async execute() {
        expect(taskActivity.snapshot()[0].tabs).toEqual([9]);
        return { content: [], details: {} };
      },
    });
    await trackPageTool('session', { ...readPageTool, execute: async () => ({ content: [], details: {} }) })
      .execute('previous', { tabId: 8 });
    await tool.execute('read', { tabId: 9 });
  } finally {
    run.end();
    vi.unstubAllGlobals();
  }
});
