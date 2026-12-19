import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { cancelElementPicker, startElementPicker } from './element-picker';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));

/** fakeBrowser 的 runtime.sendMessage 不带 sender；这里补上与真实 Chrome 一致的投递缝。 */
function messageBus() {
  const listeners = new Set<(msg: unknown, sender: chrome.runtime.MessageSender) => void>();
  vi.spyOn(chrome.runtime.onMessage, 'addListener').mockImplementation(((fn: never) => {
    listeners.add(fn);
  }) as never);
  vi.spyOn(chrome.runtime.onMessage, 'removeListener').mockImplementation(((fn: never) => {
    listeners.delete(fn);
  }) as never);
  return {
    deliver(msg: unknown, sender: chrome.runtime.MessageSender) {
      for (const listener of [...listeners]) listener(msg, sender);
    },
    size: () => listeners.size,
  };
}

async function createActiveTab(url: string): Promise<number> {
  // fakeBrowser 的 windows.getCurrent 无聚焦窗口时返回 undefined，先建一个聚焦窗口
  const window = await fakeBrowser.windows.create({ focused: true });
  const tab = await fakeBrowser.tabs.create({ url, active: true, windowId: window!.id });
  return tab.id!;
}

const vfsBase = () => chrome.runtime.getURL('/vfs.html');

describe('startElementPicker：VFS 宿主目标', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cancelElementPicker();
    vi.restoreAllMocks();
  });

  it('不走 executeScript，改发 picker-start 定向消息，结果组装成元素附件', async () => {
    const tabId = await createActiveTab(vfsBase() + '#/workspaces/s/a.html');
    const executeScript = vi.fn();
    vi.stubGlobal('chrome', {
      ...fakeBrowser,
      scripting: { executeScript },
      tabs: { ...fakeBrowser.tabs, sendMessage: vi.fn().mockResolvedValue(undefined) },
    });
    const bus = messageBus();

    const pending = startElementPicker();
    await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalled());
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(tabId, {
      type: 'cebian:picker-start',
      iframeEnterHint: 'chat.composer.vfsPreviewIframeHint',
    });
    expect(executeScript).not.toHaveBeenCalled();

    bus.deliver({
      type: 'cebian:picker-result',
      selector: '#target',
      tagName: 'p',
      path: 'html > body > p#target',
      attributes: { id: 'target', class: 'lead' },
      textContent: 'hello',
      rect: { x: 1, y: 2, width: 3, height: 4 },
    }, {
      id: chrome.runtime.id,
      url: vfsBase() + '#/workspaces/s/a.html',
      tab: { id: tabId, windowId: 9, url: vfsBase() + '#/workspaces/s/a.html' } as chrome.tabs.Tab,
      frameId: 0,
    });

    await expect(pending).resolves.toEqual({
      status: 'ok',
      attachment: {
        type: 'element',
        selector: '#target',
        tagName: 'p',
        path: 'html > body > p#target',
        attributes: { id: 'target', class: 'lead' },
        textContent: 'hello',
        rect: { x: 1, y: 2, width: 3, height: 4 },
        tabId,
        tabUrl: vfsBase() + '#/workspaces/s/a.html',
        windowId: 9,
        frameId: undefined,
        frameUrl: undefined,
      },
    });
    expect(bus.size()).toBe(0);
  });

  it('Esc 取消消息静默收敛为 cancelled', async () => {
    const tabId = await createActiveTab(vfsBase());
    vi.stubGlobal('chrome', {
      ...fakeBrowser,
      tabs: { ...fakeBrowser.tabs, sendMessage: vi.fn().mockResolvedValue(undefined) },
    });
    const bus = messageBus();

    const pending = startElementPicker();
    await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalled());
    bus.deliver({ type: 'cebian:picker-cancel' }, {
      tab: { id: tabId } as chrome.tabs.Tab,
    });
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
  });

  it('cancelElementPicker 发 picker-stop 让 VFS 页拆除 overlay，且不再走 executeScript', async () => {
    const tabId = await createActiveTab(vfsBase());
    const executeScript = vi.fn();
    vi.stubGlobal('chrome', {
      ...fakeBrowser,
      scripting: { executeScript },
      tabs: { ...fakeBrowser.tabs, sendMessage: vi.fn().mockResolvedValue(undefined) },
    });
    messageBus();

    const pending = startElementPicker();
    await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(1));
    cancelElementPicker();
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
    expect(chrome.tabs.sendMessage).toHaveBeenLastCalledWith(tabId, { type: 'cebian:picker-stop' });
    expect(executeScript).not.toHaveBeenCalled();
  });

  it('VFS 页无宿主应答（sendMessage 失败）时报 injection-failed，不静默挂起', async () => {
    await createActiveTab(vfsBase());
    vi.stubGlobal('chrome', {
      ...fakeBrowser,
      tabs: {
        ...fakeBrowser.tabs,
        sendMessage: vi.fn().mockRejectedValue(new Error('Could not establish connection. Receiving end does not exist.')),
      },
    });
    messageBus();

    const result = await startElementPicker();
    expect(result.status).toBe('error');
    if (result.status === 'error') expect(result.reason).toBe('injection-failed');
  });

  it('忽略其他标签页发来的 picker-result', async () => {
    const tabId = await createActiveTab(vfsBase());
    vi.stubGlobal('chrome', {
      ...fakeBrowser,
      tabs: { ...fakeBrowser.tabs, sendMessage: vi.fn().mockResolvedValue(undefined) },
    });
    const bus = messageBus();

    const pending = startElementPicker();
    await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalled());
    bus.deliver({ type: 'cebian:picker-cancel' }, { tab: { id: tabId + 100 } as chrome.tabs.Tab });

    bus.deliver({ type: 'cebian:picker-cancel' }, { tab: { id: tabId } as chrome.tabs.Tab });
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
  });

  it('VFS 目标下点击 iframe：定向发 enter-sandbox 给宿主，不走子 frame 注入', async () => {
    const tabId = await createActiveTab(vfsBase());
    const getAllFrames = vi.fn();
    vi.stubGlobal('chrome', {
      ...fakeBrowser,
      tabs: { ...fakeBrowser.tabs, sendMessage: vi.fn().mockResolvedValue(undefined) },
      webNavigation: { getAllFrames },
    });
    const bus = messageBus();

    const pending = startElementPicker();
    await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalled());
    bus.deliver({ type: 'cebian:picker-enter-iframe', iframeSrc: '', iframeIndex: 0 }, {
      tab: { id: tabId } as chrome.tabs.Tab,
    });
    await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(tabId, {
      type: 'cebian:picker-enter-sandbox',
      hint: 'chat.composer.vfsPreviewIframeHint',
    }));
    expect(getAllFrames).not.toHaveBeenCalled();
    // 宿主无沙箱预览：回 picker-cancel，会话安静取消。
    bus.deliver({ type: 'cebian:picker-cancel' }, { tab: { id: tabId } as chrome.tabs.Tab });
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
  });

  it('VFS 目标下点击 iframe：沙箱接管后会话保持，沙箱结果组装成附件', async () => {
    const tabId = await createActiveTab(vfsBase() + '#/workspaces/s/a.html');
    vi.stubGlobal('chrome', {
      ...fakeBrowser,
      tabs: { ...fakeBrowser.tabs, sendMessage: vi.fn().mockResolvedValue(undefined) },
    });
    const bus = messageBus();
    const pending = startElementPicker();
    await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalled());
    bus.deliver({ type: 'cebian:picker-enter-iframe', iframeSrc: '', iframeIndex: 0 }, {
      tab: { id: tabId } as chrome.tabs.Tab,
    });
    await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(tabId, {
      type: 'cebian:picker-enter-sandbox',
      hint: 'chat.composer.vfsPreviewIframeHint',
    }));
    // 会话未结束：沙箱选取进行中，等待宿主转发的结果。
    bus.deliver({
      type: 'cebian:picker-result',
      selector: '#inner',
      tagName: 'div',
      path: 'html > body > div#inner',
      attributes: { id: 'inner' },
      rect: { x: 11, y: 22, width: 33, height: 44 },
    }, {
      id: chrome.runtime.id,
      url: vfsBase() + '#/workspaces/s/a.html',
      tab: { id: tabId, windowId: 9, url: vfsBase() + '#/workspaces/s/a.html' } as chrome.tabs.Tab,
      frameId: 0,
    });
    const result = await pending;
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.attachment.selector).toBe('#inner');
      expect(result.attachment.rect).toEqual({ x: 11, y: 22, width: 33, height: 44 });
    }
  });

  it('沙箱选取中取消：宿主收到 picker-stop', async () => {
    const tabId = await createActiveTab(vfsBase());
    vi.stubGlobal('chrome', {
      ...fakeBrowser,
      tabs: { ...fakeBrowser.tabs, sendMessage: vi.fn().mockResolvedValue(undefined) },
    });
    const bus = messageBus();
    const pending = startElementPicker();
    await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalled());
    bus.deliver({ type: 'cebian:picker-enter-iframe', iframeSrc: '', iframeIndex: 0 }, {
      tab: { id: tabId } as chrome.tabs.Tab,
    });
    await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(tabId, {
      type: 'cebian:picker-enter-sandbox',
      hint: 'chat.composer.vfsPreviewIframeHint',
    }));
    cancelElementPicker();
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
    expect(chrome.tabs.sendMessage).toHaveBeenLastCalledWith(tabId, { type: 'cebian:picker-stop' });
  });
});

describe('startElementPicker：网页目标（回归）', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cancelElementPicker();
    vi.restoreAllMocks();
  });

  it('仍走 executeScript 注入并组装附件', async () => {
    const tabId = await createActiveTab('https://example.org/a');
    const executeScript = vi.fn().mockResolvedValue([]);
    const sendMessage = vi.fn();
    vi.stubGlobal('chrome', {
      ...fakeBrowser,
      scripting: { executeScript },
      tabs: { ...fakeBrowser.tabs, sendMessage },
    });
    const bus = messageBus();

    const pending = startElementPicker();
    await vi.waitFor(() => expect(executeScript).toHaveBeenCalled());
    expect(executeScript.mock.calls[0][0]).toMatchObject({
      target: { tabId },
      args: ['chat.composer.iframeEnterHint'],
    });
    expect(sendMessage).not.toHaveBeenCalled();

    bus.deliver({
      type: 'cebian:picker-result',
      selector: 'p',
      tagName: 'p',
      path: 'html > body > p',
      attributes: {},
      rect: { x: 0, y: 0, width: 10, height: 10 },
    }, {
      tab: { id: tabId, windowId: 3, url: 'https://example.org/a' } as chrome.tabs.Tab,
      frameId: 0,
    });
    const result = await pending;
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.attachment.tabUrl).toBe('https://example.org/a');
      expect(result.attachment.selector).toBe('p');
    }
  });

  it('cancelElementPicker 仍通过 executeScript 清理页内钩子', async () => {
    const tabId = await createActiveTab('https://example.org/');
    const executeScript = vi.fn().mockResolvedValue([]);
    vi.stubGlobal('chrome', { ...fakeBrowser, scripting: { executeScript } });
    messageBus();

    const pending = startElementPicker();
    await vi.waitFor(() => expect(executeScript).toHaveBeenCalledTimes(1));
    cancelElementPicker();
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
    expect(executeScript).toHaveBeenCalledTimes(2);
    expect(executeScript.mock.calls[1][0]).toMatchObject({ target: { tabId, allFrames: true } });
  });

  it('系统页仍拒绝', async () => {
    await createActiveTab('chrome://settings');
    const executeScript = vi.fn();
    vi.stubGlobal('chrome', { ...fakeBrowser, scripting: { executeScript } });
    await expect(startElementPicker()).resolves.toEqual({ status: 'error', reason: 'unsupported-page' });
    expect(executeScript).not.toHaveBeenCalled();
  });

  it('其他扩展页仍拒绝', async () => {
    await createActiveTab('chrome-extension://other-extension/vfs.html#/a');
    await expect(startElementPicker()).resolves.toEqual({ status: 'error', reason: 'unsupported-page' });
  });

  it('本扩展非 VFS 页（sidepanel）仍拒绝', async () => {
    await createActiveTab(chrome.runtime.getURL('/sidepanel.html'));
    await expect(startElementPicker()).resolves.toEqual({ status: 'error', reason: 'unsupported-page' });
  });
});
