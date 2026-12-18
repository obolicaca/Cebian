import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { sidepanelCloseBehavior } from '@/lib/persistence/storage';
import { taskDb } from '@/lib/persistence/task-db';
import {
  chatClientHandlers,
  handleChatPortDisconnect,
} from '@/entrypoints/background/chat/client-handlers';
import { sessionManager } from '@/entrypoints/background/chat/session-manager';
import { addViewing, clearViewing, isViewing } from '@/entrypoints/background/chat/viewers';
import * as portRegistry from '@/entrypoints/background/ipc/port-registry';

function createSidePanelPort(): chrome.runtime.Port {
  return {
    postMessage: vi.fn(),
    sender: {
      id: chrome.runtime.id,
      url: chrome.runtime.getURL('/sidepanel.html'),
    },
  } as unknown as chrome.runtime.Port;
}

function createSettingsPort(): chrome.runtime.Port {
  return {
    postMessage: vi.fn(),
    sender: {
      id: chrome.runtime.id,
      url: chrome.runtime.getURL('/settings.html'),
    },
  } as unknown as chrome.runtime.Port;
}

const trackedPorts: chrome.runtime.Port[] = [];

function track<T extends chrome.runtime.Port>(port: T): T {
  trackedPorts.push(port);
  return port;
}

beforeEach(async () => {
  fakeBrowser.reset();
  await taskDb.runs.clear();
});

afterEach(async () => {
  for (const port of trackedPorts.splice(0)) clearViewing(port);
  await taskDb.runs.clear();
  vi.restoreAllMocks();
});

describe('chat/client-handlers 订阅与关闭侧边栏策略', () => {
  it('带 sessionId 的 unsubscribe 只移除目标分栏，不中断任务也不影响同端口其它分栏', () => {
    const cancelSpy = vi.spyOn(sessionManager, 'cancel').mockResolvedValue();
    const port = track(createSidePanelPort());
    addViewing(port, 's1');
    addViewing(port, 's2');

    chatClientHandlers.unsubscribe!(port, { type: 'unsubscribe', sessionId: 's1' });

    expect(isViewing(port, 's1')).toBe(false);
    expect(isViewing(port, 's2')).toBe(true);
    expect(cancelSpy).not.toHaveBeenCalled();

    chatClientHandlers.unsubscribe!(port, { type: 'unsubscribe' });
    expect(isViewing(port, 's2')).toBe(false);
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it('默认 continue 策略：关闭侧边栏后所有运行中对话继续在后台运行，不取消', async () => {
    const cancelSpy = vi.spyOn(sessionManager, 'cancel').mockResolvedValue();
    vi.spyOn(sessionManager, 'activeSessionIds').mockReturnValue(['s1', 's2', 'bg-1']);
    vi.spyOn(portRegistry, 'hasSidePanelPorts').mockReturnValue(false);

    const port = track(createSidePanelPort());
    addViewing(port, 's1');
    addViewing(port, 's2');

    await handleChatPortDisconnect(port);

    expect(isViewing(port, 's1')).toBe(false);
    expect(isViewing(port, 's2')).toBe(false);
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it('abort 策略：最后一个侧边栏关闭时立即中断所有无观众普通对话（含已关单栏转入后台的任务），豁免自动任务', async () => {
    await sidepanelCloseBehavior.setValue('abort');
    const cancelSpy = vi.spyOn(sessionManager, 'cancel').mockResolvedValue();
    vi.spyOn(sessionManager, 'activeSessionIds').mockReturnValue(['s1', 'bg-ordinary', 'task-session']);
    vi.spyOn(portRegistry, 'hasSidePanelPorts').mockReturnValue(false);

    await taskDb.runs.add({
      id: 'run-1',
      taskId: 'task-1',
      name: 'Daily summary',
      model: { provider: 'openai', modelId: 'gpt-4o' },
      approvalPolicy: 'ask',
      trigger: 'schedule',
      sessionId: 'task-session',
      status: 'running',
      startedAt: Date.now(),
      unread: false,
    });

    const port = track(createSidePanelPort());
    addViewing(port, 's1');
    addViewing(port, 'task-session');

    await handleChatPortDisconnect(port);

    expect(cancelSpy).toHaveBeenCalledTimes(2);
    expect(cancelSpy).toHaveBeenCalledWith('s1');
    expect(cancelSpy).toHaveBeenCalledWith('bg-ordinary');
    expect(cancelSpy).not.toHaveBeenCalledWith('task-session');
  });

  it('abort 策略：若另一侧边栏实例仍在查看某会话，或仍有其他侧边栏打开，不误伤其会话', async () => {
    await sidepanelCloseBehavior.setValue('abort');
    const cancelSpy = vi.spyOn(sessionManager, 'cancel').mockResolvedValue();
    vi.spyOn(sessionManager, 'activeSessionIds').mockReturnValue(['s1', 'shared', 'bg-1']);
    vi.spyOn(portRegistry, 'hasSidePanelPorts').mockReturnValue(true);

    const closingPort = track(createSidePanelPort());
    const openPort = track(createSidePanelPort());
    addViewing(closingPort, 's1');
    addViewing(closingPort, 'shared');
    addViewing(openPort, 'shared');

    await handleChatPortDisconnect(closingPort);

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledWith('s1');
    expect(cancelSpy).not.toHaveBeenCalledWith('shared');
    expect(cancelSpy).not.toHaveBeenCalledWith('bg-1');
  });

  it('abort 策略：设置页端口断开不会误取消后台运行中的对话', async () => {
    await sidepanelCloseBehavior.setValue('abort');
    const cancelSpy = vi.spyOn(sessionManager, 'cancel').mockResolvedValue();
    vi.spyOn(sessionManager, 'activeSessionIds').mockReturnValue(['bg-1']);
    vi.spyOn(portRegistry, 'hasSidePanelPorts').mockReturnValue(false);

    const settingsPort = track(createSettingsPort());
    await handleChatPortDisconnect(settingsPort);

    expect(cancelSpy).not.toHaveBeenCalled();
  });
});
