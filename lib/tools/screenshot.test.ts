import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screenshotTool } from '@/lib/tools/screenshot';
import * as tabActions from '@/lib/browser/tab-actions';
import * as toolApproval from '@/lib/tools/tool-approval';

describe('screenshotTool 串行互斥与窗口定位', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    vi.spyOn(toolApproval, 'consumeToolApproval').mockResolvedValue(undefined);
    vi.spyOn(tabActions, 'executeInTabWithArgs').mockResolvedValue({ width: 1280, height: 720, dpr: 2 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('多栏并发截图严格串行：显式传 targetWindowId，互不抢占活动标签并在完成后恢复原标签', async () => {
    let activeTabId = 1;
    const events: string[] = [];

    const tabs = new Map<number, { id: number; windowId: number }>([
      [1, { id: 1, windowId: 42 }],
      [2, { id: 2, windowId: 42 }],
      [3, { id: 3, windowId: 42 }],
    ]);

    vi.spyOn(chrome.tabs, 'get').mockImplementation((async (tabId: number) => {
      return tabs.get(tabId) as chrome.tabs.Tab;
    }) as typeof chrome.tabs.get);

    vi.spyOn(chrome.tabs, 'query').mockImplementation((async (queryInfo: chrome.tabs.QueryInfo) => {
      expect(queryInfo).toEqual({ active: true, windowId: 42 });
      return [{ id: activeTabId, windowId: 42 }] as chrome.tabs.Tab[];
    }) as typeof chrome.tabs.query);

    vi.spyOn(chrome.tabs, 'update').mockImplementation((async (tabId: number, props: chrome.tabs.UpdateProperties) => {
      if (props.active) {
        activeTabId = tabId;
        events.push(`activate:${tabId}`);
      }
      return { id: tabId, windowId: 42 } as chrome.tabs.Tab;
    }) as typeof chrome.tabs.update);

    const captureSpy = vi.spyOn(chrome.tabs, 'captureVisibleTab').mockImplementation((async (windowId: number) => {
      events.push(`capture:win${windowId}:tab${activeTabId}`);
      return `data:image/jpeg;base64,TAB_${activeTabId}`;
    }) as unknown as typeof chrome.tabs.captureVisibleTab);

    const p1 = screenshotTool.execute('call-1', { tabId: 2 });
    const p2 = screenshotTool.execute('call-2', { tabId: 3 });

    await vi.runAllTimersAsync();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(captureSpy).toHaveBeenCalledWith(42, { format: 'jpeg', quality: 80 });
    expect(r1.content[1]).toEqual({ type: 'image', data: 'TAB_2', mimeType: 'image/jpeg' });
    expect(r2.content[1]).toEqual({ type: 'image', data: 'TAB_3', mimeType: 'image/jpeg' });
    // 第一轮必须完整「切到 2 → 抓 2 → 恢复 1」之后，第二轮才「切到 3 → 抓 3 → 恢复 1」
    expect(events).toEqual([
      'activate:2',
      'capture:win42:tab2',
      'activate:1',
      'activate:3',
      'capture:win42:tab3',
      'activate:1',
    ]);
    expect(activeTabId).toBe(1);
  });

  it('切标签后渲染等待期间被取消仍恢复原活动标签', async () => {
    let activeTabId = 10;
    vi.spyOn(chrome.tabs, 'get').mockImplementation((async () => (
      { id: 20, windowId: 7 } as chrome.tabs.Tab
    )) as typeof chrome.tabs.get);
    vi.spyOn(chrome.tabs, 'query').mockImplementation((async () => (
      [{ id: activeTabId, windowId: 7 }] as chrome.tabs.Tab[]
    )) as typeof chrome.tabs.query);
    vi.spyOn(chrome.tabs, 'update').mockImplementation((async (tabId: number) => {
      activeTabId = tabId;
      return { id: tabId, windowId: 7 } as chrome.tabs.Tab;
    }) as typeof chrome.tabs.update);

    const controller = new AbortController();
    const run = screenshotTool.execute('call-abort-render', { tabId: 20 }, controller.signal);

    // 等切标签完成后（进入 300ms 渲染等待）触发取消
    await vi.advanceTimersByTimeAsync(100);
    expect(activeTabId).toBe(20);
    controller.abort();

    await expect(run).rejects.toThrow();
    expect(activeTabId).toBe(10);
  });

  it('排队中的调用被取消时立即拒绝，且不会让后续排队的调用提前并发进入临界区', async () => {
    const firstCapture = Promise.withResolvers<string>();
    const activeTabs: number[] = [];
    let inCritical = 0;
    let maxConcurrency = 0;

    vi.spyOn(chrome.tabs, 'get').mockImplementation((async (tabId: number) => {
      return { id: tabId, windowId: 99 } as chrome.tabs.Tab;
    }) as typeof chrome.tabs.get);
    vi.spyOn(chrome.tabs, 'query').mockImplementation((async () => (
      [{ id: 1, windowId: 99 }] as chrome.tabs.Tab[]
    )) as typeof chrome.tabs.query);
    vi.spyOn(chrome.tabs, 'update').mockImplementation((async () => (
      { id: 1, windowId: 99 } as chrome.tabs.Tab
    )) as typeof chrome.tabs.update);

    vi.spyOn(chrome.tabs, 'captureVisibleTab').mockImplementation((async () => {
      inCritical += 1;
      maxConcurrency = Math.max(maxConcurrency, inCritical);
      try {
        if (activeTabs.length === 0) {
          activeTabs.push(1);
          return await firstCapture.promise;
        }
        activeTabs.push(3);
        return 'data:image/jpeg;base64,THIRD';
      } finally {
        inCritical -= 1;
      }
    }) as unknown as typeof chrome.tabs.captureVisibleTab);

    const p1 = screenshotTool.execute('c1', { tabId: 1 });
    // 推进定时器确保 p1 已进入 captureVisibleTab 并卡在 firstCapture
    await vi.advanceTimersByTimeAsync(600);
    expect(activeTabs).toEqual([1]);

    const abort2 = new AbortController();
    const p2 = screenshotTool.execute('c2', { tabId: 1 }, abort2.signal);
    const p3 = screenshotTool.execute('c3', { tabId: 1 });

    abort2.abort();
    await expect(p2).rejects.toThrow();

    // 即使再推进时间，p1 未完成前 p3 不得进入 captureVisibleTab
    await vi.advanceTimersByTimeAsync(1000);
    expect(activeTabs).toEqual([1]);

    firstCapture.resolve('data:image/jpeg;base64,FIRST');
    await vi.runAllTimersAsync();

    const [r1, r3] = await Promise.all([p1, p3]);
    expect(r1.content[1]).toEqual({ type: 'image', data: 'FIRST', mimeType: 'image/jpeg' });
    expect(r3.content[1]).toEqual({ type: 'image', data: 'THIRD', mimeType: 'image/jpeg' });
    expect(maxConcurrency).toBe(1);
  });
});
