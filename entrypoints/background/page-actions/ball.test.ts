import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { pageInteractionSettings, resolvePageInteractionSettings } from '@/lib/persistence/storage';
import { resolveBall } from '@/lib/page-actions/ball';
import { defaultPrompt } from '@/lib/page-actions/ball-labels';
import { setupBall } from './ball';

const mocks = vi.hoisted(() => ({
  openReadySidePanel: vi.fn(),
  organize: vi.fn(),
  initI18n: vi.fn().mockResolvedValue(undefined),
  purge: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/lib/page-actions/manager', () => ({
  openReadySidePanel: mocks.openReadySidePanel,
}));

vi.mock('./group', () => ({
  organize: mocks.organize,
}));

vi.mock('./translate', () => ({
  purge: mocks.purge,
  translate: vi.fn(),
  translateBatch: vi.fn(),
}));

vi.mock('@/lib/i18n', () => ({
  t: (key: string) => key,
  initI18n: mocks.initI18n,
}));

type MessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
) => unknown;

function mountBallListener() {
  let listener: MessageListener | undefined;
  const sendMessage = vi.fn();
  const runtime = chrome.runtime;
  const tabs = chrome.tabs;

  vi.spyOn(runtime.onMessage, 'addListener').mockImplementation((fn) => {
    listener = fn as MessageListener;
  });
  vi.spyOn(runtime.onConnect, 'addListener').mockImplementation(() => {});
  vi.spyOn(tabs.onRemoved, 'addListener').mockImplementation(() => {});
  vi.spyOn(runtime, 'sendMessage').mockImplementation(sendMessage);

  setupBall();
  if (!listener) throw new Error('setupBall did not register onMessage listener');

  return {
    sendMessage,
    dispatch(message: unknown, sender: chrome.runtime.MessageSender) {
      return new Promise<unknown>((resolve) => {
        const keepOpen = listener!(message, sender, resolve);
        if (keepOpen !== true) resolve(undefined);
      });
    },
  };
}

describe('setupBall panel delivery', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.restoreAllMocks();
    mocks.openReadySidePanel.mockResolvedValue(true);
    mocks.organize.mockReset();
  });

  it('内置「总结当前页面」直接投递标准 Prompt，不附带纯文本快照和禁工具指令', async () => {
    await pageInteractionSettings.setValue(resolvePageInteractionSettings({ showFloatingBall: true }));
    const { dispatch, sendMessage } = mountBallListener();

    sendMessage.mockImplementation(async (msg: { kind?: string }) => {
      if (msg.kind === 'ball-destination') return 'session-1';
      if (msg.kind === 'ball-ready') return true;
      if (msg.kind === 'ball-deliver') return true;
      return undefined;
    });

    const response = await dispatch(
      { kind: 'ball', id: 'summary', op: 'panel', request: 'req-summary' },
      { id: chrome.runtime.id, frameId: 0, url: 'https://example.com/article', tab: { id: 10, windowId: 7 } as chrome.tabs.Tab },
    );

    expect(response).toEqual({});
    const delivered = sendMessage.mock.calls.find(([msg]) => msg?.kind === 'ball-deliver')?.[0];
    expect(delivered).toEqual({
      kind: 'ball-deliver',
      expected: 'session-1',
      windowId: 7,
      model: undefined,
      text: defaultPrompt('summary'),
    });
    expect(delivered).not.toHaveProperty('title');
    expect(delivered.text).not.toContain('Do not call tools.');
  });

  it('内置「提取页面要点」使用用户自定义 Prompt 且不拼接快照包装', async () => {
    const settings = resolvePageInteractionSettings({ showFloatingBall: true });
    settings.ball.actions = settings.ball.actions.map((a) =>
      a.id === 'extract' ? { ...a, prompt: '只列出三条核心结论' } : a,
    );
    await pageInteractionSettings.setValue(settings);
    const { dispatch, sendMessage } = mountBallListener();

    sendMessage.mockImplementation(async (msg: { kind?: string }) => {
      if (msg.kind === 'ball-destination') return null;
      if (msg.kind === 'ball-ready') return true;
      if (msg.kind === 'ball-deliver') return true;
      return undefined;
    });

    const response = await dispatch(
      { kind: 'ball', id: 'extract', op: 'panel', request: 'req-extract' },
      { id: chrome.runtime.id, frameId: 0, url: 'https://example.com/notes', tab: { id: 11, windowId: 7 } as chrome.tabs.Tab },
    );

    expect(response).toEqual({});
    const delivered = sendMessage.mock.calls.find(([msg]) => msg?.kind === 'ball-deliver')?.[0];
    expect(delivered).toEqual({
      kind: 'ball-deliver',
      expected: null,
      windowId: 7,
      model: undefined,
      text: '只列出三条核心结论',
    });
    expect(delivered).not.toHaveProperty('title');
  });

  it('自定义侧边栏动作保持页面快照包装与标题覆盖', async () => {
    const settings = resolvePageInteractionSettings({
      showFloatingBall: true,
      ball: resolveBall({
        actions: [
          {
            id: 'custom:brief',
            enabled: true,
            scope: { include: [], exclude: [] },
            name: '极简改写',
            prompt: '把正文改成 100 字摘要',
            popup: false,
          },
        ],
      }),
    });
    await pageInteractionSettings.setValue(settings);
    const { dispatch, sendMessage } = mountBallListener();

    sendMessage.mockImplementation(async (msg: { kind?: string }) => {
      if (msg.kind === 'ball-destination') return 'session-2';
      if (msg.kind === 'ball-ready') return true;
      if (msg.kind === 'ball-deliver') return true;
      return undefined;
    });

    const response = await dispatch(
      { kind: 'ball', id: 'custom:brief', op: 'panel', request: 'req-custom', title: 'Example', text: 'Captured body' },
      { id: chrome.runtime.id, frameId: 0, url: 'https://example.com/post', tab: { id: 12, windowId: 9 } as chrome.tabs.Tab },
    );

    expect(response).toEqual({});
    const delivered = sendMessage.mock.calls.find(([msg]) => msg?.kind === 'ball-deliver')?.[0];
    expect(delivered).toMatchObject({
      kind: 'ball-deliver',
      expected: 'session-2',
      windowId: 9,
      title: '极简改写 · Example',
    });
    expect(delivered.text).toContain('把正文改成 100 字摘要');
    expect(delivered.text).toContain('Do not call tools.');
    expect(delivered.text).toContain('Captured body');
  });

  it('侧边栏 ball-organize-tabs 与悬浮球共用同一后台 organize 接口并透传兜底模型和撤销令牌', async () => {
    const settings = resolvePageInteractionSettings({
      showFloatingBall: false,
      ball: resolveBall({ domain: true }),
    });
    await pageInteractionSettings.setValue(settings);
    mocks.organize.mockResolvedValue({ status: 'done', undo: 'undo-1' });
    const { dispatch } = mountBallListener();

    const response = await dispatch(
      {
        kind: 'ball-organize-tabs',
        windowId: 42,
        undo: 'undo-0',
        model: { provider: 'custom:magpie', modelId: 'qwen-cn/kimi-k3.1-pro' },
      },
      { id: chrome.runtime.id, url: chrome.runtime.getURL('/sidepanel.html') },
    );

    expect(response).toEqual({ status: 'done', undo: 'undo-1' });
    expect(mocks.organize).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ domain: true }),
      'undo-0',
      { provider: 'custom:magpie', modelId: 'qwen-cn/kimi-k3.1-pro' },
    );
  });

  it('以独立标签页打开的 sidepanel.html（带 sender.tab）也可调用 ball-organize-tabs', async () => {
    await pageInteractionSettings.setValue(resolvePageInteractionSettings({ showFloatingBall: false }));
    mocks.organize.mockResolvedValue({ status: 'done' });
    const { dispatch } = mountBallListener();

    const response = await dispatch(
      { kind: 'ball-organize-tabs', windowId: 77 },
      {
        id: chrome.runtime.id,
        url: chrome.runtime.getURL('/sidepanel.html#/chat/new'),
        tab: { id: 8, windowId: 77 } as chrome.tabs.Tab,
      },
    );

    expect(response).toEqual({ status: 'done' });
    expect(mocks.organize).toHaveBeenCalledWith(77, expect.any(Object), undefined, undefined);
  });

  it('网页内容脚本不得绕过权限调用 ball-organize-tabs', async () => {
    await pageInteractionSettings.setValue(resolvePageInteractionSettings({ showFloatingBall: false }));
    const { dispatch } = mountBallListener();

    const response = await dispatch(
      { kind: 'ball-organize-tabs', windowId: 42 },
      { id: chrome.runtime.id, frameId: 0, url: 'https://example.com', tab: { id: 1, windowId: 42 } as chrome.tabs.Tab },
    );

    expect(response).toBeUndefined();
    expect(mocks.organize).not.toHaveBeenCalled();
  });

  it('悬浮球 op: tabs 继续走同一个 organize 后台接口', async () => {
    await pageInteractionSettings.setValue(resolvePageInteractionSettings({ showFloatingBall: true }));
    mocks.organize.mockResolvedValue({ status: 'done', undo: 'undo-2' });
    const { dispatch } = mountBallListener();

    const response = await dispatch(
      { kind: 'ball', id: 'tabs', op: 'tabs', undo: 'undo-prev' },
      { id: chrome.runtime.id, frameId: 0, url: 'https://example.com', tab: { id: 5, windowId: 99 } as chrome.tabs.Tab },
    );

    expect(response).toEqual({ status: 'done', undo: 'undo-2' });
    expect(mocks.organize).toHaveBeenCalledWith(99, expect.any(Object), 'undo-prev');
  });

  it('ball-purge 允许从 sidepanel.html 与 settings.html 调用，但拒绝网页内容脚本', async () => {
    mocks.purge.mockClear();
    mocks.purge.mockResolvedValue(true);
    const { dispatch } = mountBallListener();

    const fromSidepanel = await dispatch(
      { kind: 'ball-purge' },
      { id: chrome.runtime.id, url: chrome.runtime.getURL('/sidepanel.html#/settings/page-interaction') },
    );
    expect(fromSidepanel).toBe(true);

    const fromSettings = await dispatch(
      { kind: 'ball-purge' },
      { id: chrome.runtime.id, url: chrome.runtime.getURL('/settings.html#/page-interaction') },
    );
    expect(fromSettings).toBe(true);

    const fromWeb = await dispatch(
      { kind: 'ball-purge' },
      { id: chrome.runtime.id, frameId: 0, url: 'https://example.com', tab: { id: 1, windowId: 1 } as chrome.tabs.Tab },
    );
    expect(fromWeb).toBeUndefined();
    expect(mocks.purge).toHaveBeenCalledTimes(2);
  });

  it('内置总结走 panel 投递前会先等待 initI18n 完成', async () => {
    await pageInteractionSettings.setValue(resolvePageInteractionSettings({ showFloatingBall: true }));
    mocks.openReadySidePanel.mockResolvedValue(true);
    mocks.initI18n.mockClear();
    let resolveI18n!: () => void;
    mocks.initI18n.mockReturnValueOnce(new Promise<void>((r) => { resolveI18n = r; }));
    const { dispatch, sendMessage } = mountBallListener();
    sendMessage.mockImplementation(async (m: { kind?: string }) => {
      if (m.kind === 'ball-destination') return null;
      if (m.kind === 'ball-ready') return true;
      if (m.kind === 'ball-deliver') return true;
      return undefined;
    });

    const pending = dispatch(
      { kind: 'ball', id: 'summary', op: 'panel', request: 'req-i18n-1' },
      { id: chrome.runtime.id, frameId: 0, url: 'https://example.com', tab: { id: 1, windowId: 10 } as chrome.tabs.Tab },
    );
    await vi.waitFor(() => expect(mocks.initI18n).toHaveBeenCalledTimes(1));
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'ball-deliver' }));
    resolveI18n();
    expect(await pending).toEqual({});
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ball-deliver', text: defaultPrompt('summary') }));
  });
});
