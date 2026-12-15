import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { taskActivity } from '@/lib/agent/task-activity';
import { createPermissionGate, type RequestDecisionFn } from '@/lib/agent/tool-permissions';
import type { BeforeToolCallContext } from '@earendil-works/pi-agent-core';
import { trackPageTool } from './track-page-tool';
import { readPageTool } from './read-page';
import { tabTool } from './tab';
import { chromeApiTool } from './chrome-api-tool';

function event<Args extends unknown[]>() {
  const listeners = new Set<(...args: Args) => void>();
  return {
    addListener: (listener: (...args: Args) => void) => listeners.add(listener),
    removeListener: (listener: (...args: Args) => void) => listeners.delete(listener),
    emit: (...args: Args) => listeners.forEach(listener => listener(...args)),
  };
}

it.each([tabTool, chromeApiTool].flatMap(tool =>
  ['complete', 'failed', 'cancelled', 'closed'].map(outcome => ({ tool, outcome })),
))('tracks a slow $tool.name reload until $outcome', async ({ tool, outcome }) => {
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
    const params = tool === tabTool ? { action: 'reload', tabId: 7 }
      : { namespace: 'tabs', method: 'reload', args: [7, { bypassCache: true }] };
    const result = trackPageTool('reload', tool).execute('reload', params, controller.signal);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    if (tool === chromeApiTool) expect(reload).toHaveBeenCalledWith(7, { bypassCache: true });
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

it('keeps implicit reload approval and activity on the approved tab after focus changes', async () => {
  let active = 7;
  const query = vi.fn(async () => [{ id: active, windowId: 1 }]);
  const reload = vi.fn(async () => {});
  const onUpdated = event<[number, { status: string }, {}]>();
  vi.stubGlobal('chrome', {
    tabs: { query, reload, onUpdated, onRemoved: event(),
      get: async (id: number) => ({ id, url: `https://example.org/${id}` }) },
    webNavigation: { onErrorOccurred: event() },
  });
  const run = taskActivity.start('implicit');
  try {
    const decide = vi.fn<RequestDecisionFn>(async () => { active = 8; return 'once'; });
    const gate = createPermissionGate([], decide, () => 'ask');
    const args = { namespace: 'tabs', method: 'reload', args: [{ bypassCache: false }] };
    const toolCall = { id: 'implicit', name: 'chrome_api', arguments: args };
    expect(await gate({ toolCall, args, context: {} } as unknown as BeforeToolCallContext)).toBeUndefined();
    expect(decide.mock.calls[0][3]).toBe(7);
    const result = trackPageTool('implicit', chromeApiTool).execute('implicit', args);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledWith(7, { bypassCache: false }));
    expect(query).toHaveBeenCalledOnce();
    expect(taskActivity.snapshot()[0].tabs).toEqual([7]);
    onUpdated.emit(7, { status: 'loading' }, {});
    onUpdated.emit(7, { status: 'complete' }, {});
    await expect(result).resolves.toEqual({ content: [{ type: 'text', text: '(no return value)' }], details: {} });
  } finally {
    run.end();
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
