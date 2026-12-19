import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { findTabReferences, tabReferenceToken } from '@/lib/agent/tab-references';
import type { ElementAttachment } from '@/lib/agent/attachments';
import { taskDb } from '@/lib/persistence/task-db';
import type { Task, TaskRun } from '@/lib/tasks/types';
import { snapshotTabReferences } from '../agent/tab-references';
import { withTaskPages } from './task-page';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));
vi.mock('../agent/tab-references', () => ({
  snapshotTabReferences: vi.fn(async (request: string, _budget: number) => ({ request, context: '[]' })),
}));

const url = 'https://example.com/report?current=1';
const frameUrl = 'https://frames.example.com/widget';
const model = { provider: 'test', modelId: 'test' };
const task: Task = {
  id: 'task', name: 'report', instruction: 'Read the report', model, approvalPolicy: 'ask',
  schedule: { kind: 'once', when: 0, zone: 'UTC' }, createdAt: 0, enabled: true,
};
const run: TaskRun = {
  id: 'run', taskId: task.id, name: task.name, model, approvalPolicy: 'ask',
  trigger: 'schedule', pageUrl: url, startedAt: 0, status: 'running',
};
const element: ElementAttachment = {
  type: 'element', selector: '#report', tagName: 'DIV', path: '', attributes: {}, tabId: 80,
  tabUrl: url, windowId: 42, frameId: 7, frameUrl,
};
const budget = vi.fn(async (_request: string) => 321);
const pageError = 'chat.scheduledTasks.pageUnavailable';
const elementError = 'chat.scheduledTasks.elementUnavailable';

function event<Args extends unknown[]>() {
  const listeners = new Set<(...args: Args) => void>();
  return {
    addListener: (listener: (...args: Args) => void) => { listeners.add(listener); },
    removeListener: (listener: (...args: Args) => void) => { listeners.delete(listener); },
    emit: (...args: Args) => { for (const listener of listeners) listener(...args); },
    listeners,
  };
}

function fakeChrome() {
  let id = 0;
  const tabs = new Map<number, chrome.tabs.Tab>();
  const onActivated = event<[{ tabId: number }]>();
  const onUpdated = event<[number, chrome.tabs.OnUpdatedInfo]>();
  const onRemoved = event<[number]>();
  function addTab(url: string) {
    const tab: chrome.tabs.Tab & { id: number } = {
      id: ++id, url, status: 'complete', active: false, pinned: false,
      index: id, windowId: 1, highlighted: false, incognito: false,
      autoDiscardable: true, discarded: false, selected: false, frozen: false, groupId: -1, lastAccessed: 0,
    };
    tabs.set(id, tab);
    return tab;
  }
  const get = vi.fn(async (tabId: number) => {
    const tab = tabs.get(tabId);
    if (!tab) throw new Error('No tab');
    return { ...tab };
  });
  const api = {
    tabs: {
      onActivated, onUpdated, onRemoved, get,
      query: vi.fn(async () => [...tabs.values()]),
      create: vi.fn(async () => addTab('about:blank')),
      update: vi.fn(async (id: number, change: { url: string }) => {
        Object.assign(tabs.get(id)!, change);
        onUpdated.emit(id, change);
        return get(id);
      }),
      remove: vi.fn(async (id: number) => {
        tabs.delete(id);
        onRemoved.emit(id);
      }),
    },
    webNavigation: {
      getFrame: vi.fn(async ({ tabId }: { tabId: number }) =>
        ({ url: (await get(tabId)).url, errorOccurred: false })),
      getAllFrames: vi.fn<() => Promise<chrome.webNavigation.GetAllFrameResultDetails[]>>(),
    },
    scripting: {
      executeScript: vi.fn<(script: {
        target: chrome.scripting.InjectionTarget;
        func: (selector: string, source: string) => unknown;
        args: [string, string];
      }) => Promise<chrome.scripting.InjectionResult[]>>(),
    },
    runtime: { id: 'test-extension-id', getURL: (path: string) => `chrome-extension://test-extension-id/${path.replace(/^\//u, '')}` },
  };
  vi.stubGlobal('chrome', api);
  return { ...api, addTab, open: tabs };
}

const frame = (frameId: number, url: string): chrome.webNavigation.GetAllFrameResultDetails => ({
  frameId, url, documentId: 'document-' + frameId, documentLifecycle: 'active',
  frameType: frameId ? 'sub_frame' : 'outermost_frame', parentFrameId: frameId ? 0 : -1,
  processId: 1, errorOccurred: false,
});
let browser: ReturnType<typeof fakeChrome>;

beforeEach(() => {
  vi.clearAllMocks();
  browser = fakeChrome();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await taskDb.navigation.clear();
});

it('keeps overlapping tasks on different temporary tabs and rejects an explicit borrow', async () => {
  const ready = Promise.withResolvers<number>();
  const finish = Promise.withResolvers<void>();
  const first = withTaskPages(task, run, budget, async (text) => {
    const { tabId } = findTabReferences(text)[0].ref;
    expect(snapshotTabReferences).toHaveBeenLastCalledWith(expect.any(String), 321, new Set([tabId]));
    ready.resolve(tabId);
    await finish.promise;
  });
  const firstId = await ready.promise;
  try {
    await expect(withTaskPages(task, { ...run, tabId: firstId }, budget, vi.fn())).rejects.toThrow(pageError);
    const secondId = await withTaskPages(task, { ...run, id: 'other' }, budget,
      async text => findTabReferences(text)[0].ref.tabId);
    expect(secondId).not.toBe(firstId);
    expect(browser.tabs.remove.mock.calls).toEqual([[secondId]]);
    expect(await taskDb.navigation.get(firstId)).toMatchObject({ suppressed: true });
  } finally {
    finish.resolve();
    await first;
  }
  expect(browser.tabs.remove).toHaveBeenLastCalledWith(firstId);
  expect(await taskDb.navigation.count()).toBe(0);
});

it('reuses a matching user tab and supplies the rebound request and model budget to snapshotting', async () => {
  const user = browser.addTab(url);
  const instruction = tabReferenceToken({ id: 'saved', title: 'Old', url: url + '#saved', tabId: 23 });
  await withTaskPages({ ...task, instruction }, { ...run, tabId: user.id }, budget, async text => {
    expect(findTabReferences(text).map(({ ref }) => ref.tabId)).toEqual([user.id]);
  });
  expect(budget).toHaveBeenCalledOnce();
  expect(snapshotTabReferences).toHaveBeenCalledWith(budget.mock.calls[0][0], 321, new Set());
  expect(browser.tabs.create).not.toHaveBeenCalled();
  expect(browser.tabs.remove).not.toHaveBeenCalled();
});

it('VFS 引用原样透传给快照层，不开网页标签也不改写 hash', async () => {
  const vfsUrl = 'chrome-extension://test-extension-id/vfs.html#' + encodeURIComponent('/workspaces/s/notes.md');
  const instruction = tabReferenceToken({ id: 'vfs', title: 'notes.md', url: vfsUrl, tabId: 55 });
  await withTaskPages({ ...task, instruction }, { ...run, pageUrl: undefined }, budget, async text => {
    expect(findTabReferences(text).map(({ ref }) => [ref.tabId, ref.url])).toEqual([[55, vfsUrl]]);
  });
  expect(snapshotTabReferences).toHaveBeenCalledWith(instruction, 321, new Set());
  expect(browser.tabs.create).not.toHaveBeenCalled();
  expect(browser.tabs.update).not.toHaveBeenCalled();
});

it('waits for the initial about:blank navigation before updating an unopened task page', async () => {
  const created = Promise.withResolvers<chrome.tabs.Tab>();
  browser.tabs.create.mockImplementationOnce(async () => {
    const tab = browser.addTab('');
    Object.assign(tab, { status: 'loading', pendingUrl: 'about:blank' });
    created.resolve(tab);
    return tab;
  });
  const running = withTaskPages(task, run, budget, vi.fn());
  const tab = await created.promise;
  await vi.waitFor(() => expect(browser.tabs.get).toHaveBeenCalledWith(tab.id));
  expect(browser.tabs.update).not.toHaveBeenCalled();
  Object.assign(tab, { status: 'complete', url: 'about:blank', pendingUrl: undefined });
  await running;
  expect(browser.tabs.update.mock.calls).toEqual([[tab.id, { url }]]);
  expect(browser.tabs.remove).toHaveBeenCalledWith(tab.id);
});

it('restarts an owned unloaded blank tab after a provisional target navigation is lost', async () => {
  const update = browser.tabs.update.getMockImplementation()!;
  browser.tabs.update.mockImplementationOnce(async id => {
    const tab = browser.open.get(id)!;
    Object.assign(tab, { status: 'unloaded', url: 'about:blank', pendingUrl: undefined });
    return tab;
  });
  browser.tabs.update.mockImplementationOnce(async (id, change) => {
    browser.open.get(id)!.status = 'complete';
    return update(id, change);
  });
  const consume = vi.fn();
  await withTaskPages(task, run, budget, consume);
  expect(browser.tabs.update.mock.calls).toEqual([[1, { url }], [1, { url }]]);
  expect(consume).toHaveBeenCalledOnce();
});

it('closes the blank tab and clears the marker when navigation rejects', async () => {
  browser.tabs.update.mockRejectedValueOnce(new Error('Update rejected'));
  await expect(withTaskPages(task, run, budget, vi.fn())).rejects.toThrow('Update rejected');
  expect(browser.open.size).toBe(0);
  expect(await taskDb.navigation.count()).toBe(0);
  expect(browser.tabs.onActivated.listeners.size).toBe(0);
  expect(browser.tabs.onUpdated.listeners.size).toBe(0);
  expect(browser.tabs.onRemoved.listeners.size).toBe(0);
});

it('closes the blank tab when the suppression write fails', async () => {
  vi.spyOn(taskDb.navigation, 'put').mockRejectedValueOnce(new Error('Database unavailable'));
  await expect(withTaskPages(task, run, budget, vi.fn())).rejects.toThrow('Database unavailable');
  expect(browser.open.size).toBe(0);
  expect(browser.tabs.update).not.toHaveBeenCalled();
});

it('cleans up a Chrome error page displayed at the requested URL', async () => {
  const consume = vi.fn();
  browser.webNavigation.getFrame.mockResolvedValueOnce({ url, errorOccurred: true });
  await expect(withTaskPages(task, run, budget, consume)).rejects.toThrow(pageError);
  expect(consume).not.toHaveBeenCalled();
  expect(browser.open.size).toBe(0);
  expect(await taskDb.navigation.count()).toBe(0);
});

it('cleans up a temporary tab when the page never finishes loading', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  try {
    const loading = Promise.withResolvers<void>();
    browser.tabs.update.mockImplementationOnce(async id => {
      const tab = browser.open.get(id)!;
      Object.assign(tab, { url, status: 'loading' });
      loading.resolve();
      return tab;
    });
    const failure = expect(withTaskPages(task, run, budget, vi.fn())).rejects.toThrow(pageError);
    await loading.promise;
    await vi.advanceTimersByTimeAsync(25_100);
    await failure;
    expect(browser.open.size).toBe(0);
    expect(await taskDb.navigation.count()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('retains a tab activated and then left by the user, and releases its suppression', async () => {
  await withTaskPages(task, run, budget, async () => {
    const id = [...browser.open.keys()][0];
    browser.tabs.onActivated.emit({ tabId: id });
    expect(browser.open.get(id)?.active).toBe(false);
  });
  expect(browser.tabs.remove).not.toHaveBeenCalled();
  expect(await taskDb.navigation.toArray()).toEqual([
    { tabId: 1, url: 'https://example.com/report', suppressed: false },
  ]);
});

it('retains a previously loaded tab after navigation away and back', async () => {
  await withTaskPages(task, run, budget, async () => {
    await browser.tabs.update(1, { url: 'https://example.com/other' });
    await browser.tabs.update(1, { url });
  });
  expect(browser.tabs.remove).not.toHaveBeenCalled();
});

it('does not recreate a marker deleted while releasing a retained tab', async () => {
  const update = taskDb.navigation.update.bind(taskDb.navigation);
  vi.spyOn(taskDb.navigation, 'update').mockImplementationOnce((id, changes) =>
    Dexie.Promise.resolve(browser.tabs.remove(Number(id)))
      .then(() => taskDb.navigation.delete(Number(id)))
      .then(() => update(id, changes)));
  await withTaskPages(task, run, budget, async () => {
    browser.tabs.onActivated.emit({ tabId: 1 });
  });
  expect(await taskDb.navigation.count()).toBe(0);
});

it('does not leave suppression behind when the blank tab closes during marker creation', async () => {
  const put = taskDb.navigation.put.bind(taskDb.navigation);
  vi.spyOn(taskDb.navigation, 'put').mockImplementationOnce(row =>
    Dexie.Promise.resolve(browser.tabs.remove(row.tabId))
      .then(() => taskDb.navigation.delete(row.tabId))
      .then(() => put(row)));
  await expect(withTaskPages(task, run, budget, vi.fn())).rejects.toThrow(pageError);
  expect(browser.tabs.update).not.toHaveBeenCalled();
  expect(await taskDb.navigation.count()).toBe(0);
});

it('relocates an iframe by URL to its current document and refreshes attachment metadata', async () => {
  const main = frame(0, url);
  const child = frame(19, frameUrl);
  browser.webNavigation.getAllFrames.mockResolvedValue([main, frame(7, frameUrl + '/other'), child]);
  browser.scripting.executeScript.mockImplementation(async ({ func, args, target }) => {
    expect(target).toEqual({ tabId: 1, documentIds: [child.documentId] });
    const querySelector = vi.fn(() => ({ textContent: ' Fresh ', attributes: [{ name: 'id', value: 'report' }] }));
    vi.stubGlobal('document', { querySelector });
    vi.stubGlobal('location', { href: frameUrl + '/other' });
    expect(func(...args)).toBeNull();
    expect(querySelector).not.toHaveBeenCalled();
    vi.stubGlobal('location', { href: frameUrl });
    return [{ frameId: 19, documentId: child.documentId, result: func(...args) }];
  });
  await withTaskPages({ ...task, attachments: [element] }, run, budget, async (_text, attachments) => {
    expect(attachments).toEqual([{
      ...element, tabId: 1, windowId: 1, frameId: 19, textContent: 'Fresh', attributes: { id: 'report' },
    }]);
  });
});

it.each([
  { label: 'a different top-level page', frames: [frame(0, url + '-other'), frame(19, frameUrl)] },
  { label: 'an iframe with the wrong URL', frames: [frame(0, url), frame(7, frameUrl + '/other')] },
  { label: 'multiple iframe candidates with the same URL', frames: [frame(0, url), frame(7, frameUrl), frame(19, frameUrl)] },
])('rejects $label before reading the element', async ({ frames }) => {
  browser.webNavigation.getAllFrames.mockResolvedValue(frames);
  await expect(withTaskPages({ ...task, attachments: [element] }, run, budget, vi.fn())).rejects.toThrow(elementError);
  expect(browser.scripting.executeScript).not.toHaveBeenCalled();
  expect(browser.open.size).toBe(0);
});

it('reads a saved element on its original page when a different URL matched the trigger prefix', async () => {
  const trigger = browser.addTab('https://example.com/report/other');
  const source = browser.addTab(url);
  const child = frame(19, frameUrl);
  browser.webNavigation.getAllFrames.mockResolvedValue([frame(0, url), child]);
  browser.scripting.executeScript.mockResolvedValue([
    { frameId: child.frameId, documentId: child.documentId, result: { textContent: 'correct source', attributes: {} } },
  ]);
  const prefixTask: Task = {
    ...task, attachments: [element], schedule: { kind: 'url', url: 'https://example.com/report', match: 'prefix' },
  };
  await withTaskPages(prefixTask, { ...run, tabId: trigger.id, pageUrl: trigger.url, trigger: 'url' },
    budget, async (_text, attachments) => {
      expect(attachments[0]).toMatchObject({ tabId: source.id, tabUrl: url, textContent: 'correct source' });
    });
  expect(browser.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({
    target: { tabId: source.id, documentIds: [child.documentId] },
  }));
});

it('rejects a document replaced during element reading even at the same URL', async () => {
  const [main, child] = [frame(0, url), frame(19, frameUrl)];
  browser.webNavigation.getAllFrames.mockResolvedValueOnce([main, child])
    .mockResolvedValueOnce([main, { ...child, documentId: 'replacement' }]);
  browser.scripting.executeScript.mockResolvedValueOnce([
    { frameId: child.frameId, documentId: child.documentId, result: { textContent: 'old', attributes: {} } },
  ]);
  const consume = vi.fn();
  await expect(withTaskPages({ ...task, attachments: [element] }, run, budget, consume)).rejects.toThrow(elementError);
  expect(consume).not.toHaveBeenCalled();
});

it('resolves a saved bare homepage to the existing browser URL and preserves query distinctions', async () => {
  browser.addTab('https://example.com/?account=other');
  const home = browser.addTab('https://example.com/');
  await withTaskPages(task, { ...run, pageUrl: 'https://EXAMPLE.com:443#saved' }, budget, async text => {
    expect(findTabReferences(text)[0].ref).toMatchObject({ tabId: home.id, url: home.url });
  });
  expect(browser.tabs.create).not.toHaveBeenCalled();
});

it('reads the triggering tab for an @ reference saved on the setup page', async () => {
  const setup = browser.addTab('https://example.com/docs/a');
  const other = browser.addTab('https://example.com/docs/b?account=current');
  const trigger = browser.addTab(other.url!);
  const instruction = tabReferenceToken({ id: 'saved', tabId: setup.id, title: 'Setup', url: setup.url! });
  const schedule = { kind: 'url', url: 'https://example.com/docs', match: 'prefix' } as const;
  await withTaskPages({ ...task, instruction, schedule },
    { ...run, trigger: 'url', tabId: trigger.id, pageUrl: trigger.url }, budget, async text => {
      const refs = findTabReferences(text).map(({ ref }) => ref);
      expect(refs.find(ref => ref.id === 'saved')).toMatchObject({ url: trigger.url, tabId: trigger.id });
      expect(refs.every(ref => ref.tabId === trigger.id)).toBe(true);
    });
  expect(browser.tabs.create).not.toHaveBeenCalled();
});

it('resolves each explicitly referenced URL when the run has no bound target', async () => {
  const tabs = [browser.addTab('https://a.example/'), browser.addTab('https://b.example/')];
  const instruction = tabs.map(tab => tabReferenceToken({ id: String(tab.id), title: '', tabId: 92, url: tab.url! })).join(' ');
  await withTaskPages({ ...task, instruction }, { ...run, pageUrl: undefined }, budget, async text => {
    expect(findTabReferences(text).map(({ ref }) => ref.tabId)).toEqual(tabs.map(tab => tab.id));
  });
});

it('sets suppression before navigating and releases the temporary page when the consumer fails', async () => {
  const update = browser.tabs.update.getMockImplementation()!;
  browser.tabs.update.mockImplementationOnce(async (tabId, change) => {
    expect((await taskDb.navigation.get(tabId))?.suppressed).toBe(true);
    return update(tabId, change);
  });
  await expect(withTaskPages(task, run, budget, async () => { throw new Error('model offline'); }))
    .rejects.toThrow('model offline');
  expect(browser.open.size).toBe(0);
  expect(await taskDb.navigation.count()).toBe(0);
});

it('binds a saved matching reference to the actual triggering page', async () => {
  const tab = browser.addTab('https://example.com/docs/today');
  const saved = 'https://example.com/docs/yesterday';
  const instruction = tabReferenceToken({id:'docs',title:'Docs',url:saved,tabId:42});
  const schedule = {kind:'url',url:'https://example.com/docs',match:'prefix'} as const;
  await withTaskPages({...task, instruction, schedule}, {...run, trigger:'url',pageUrl:tab.url,tabId:tab.id}, budget, async text => {
    expect(findTabReferences(text).map(({ref}) => ref.url)).toEqual([tab.url]);
  });
  expect(browser.tabs.create).not.toHaveBeenCalled();
});

it('recognizes the canonical trailing slash on an existing homepage', async () => {
  const tab = browser.addTab('https://example.com/');
  await withTaskPages(task, {...run,pageUrl:'https://example.com'},budget,async text => {
    expect(findTabReferences(text)[0].ref.tabId).toBe(tab.id);
  });
  expect(browser.tabs.create).not.toHaveBeenCalled();
});
