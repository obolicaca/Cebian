import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { SettingsOutletContext } from '@/components/settings/SettingsLayout';
import { virtualShellSettings, type VirtualShellSettings } from '@/lib/persistence/storage';
import { SHELL_COMMAND_GROUPS } from '@/lib/shell/command-reference';
import { ChatSection } from './ChatSection';

vi.mock('@/lib/i18n', () => ({
  getDisplayLanguage: () => 'en',
  t: (key: string, subs?: string[]) => (subs?.length ? `${key}(${subs.join(',')})` : key),
}));

const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

function renderChatSection(root: Root) {
  const outletContext: SettingsOutletContext = {
    basePath: '/settings',
    breakpoint: 'wide',
  };
  return act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: ['/settings/chat'] },
        createElement(
          Routes,
          null,
          createElement(
            Route,
            { path: '/settings', element: createElement(Outlet, { context: outletContext }) },
            createElement(Route, { path: 'chat/*', element: createElement(ChatSection) }),
          ),
        ),
      ),
    );
  });
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('ChatSection VirtualShellPanel', () => {
  let root: Root;

  beforeEach(() => {
    const { window } = parseHTML('<html><body><main></main></body></html>');
    for (const key of [
      'window',
      'document',
      'HTMLElement',
      'HTMLButtonElement',
      'HTMLInputElement',
      'HTMLTextAreaElement',
      'HTMLFormElement',
      'Event',
      'KeyboardEvent',
      'MouseEvent',
      'MutationObserver',
      'Node',
      'Element',
    ]) {
      if (window[key] !== undefined) vi.stubGlobal(key, window[key]);
    }
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    fakeBrowser.reset();
    root = createRoot(document.querySelector('main')!);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function virtualShellSection(): HTMLElement {
    return document.querySelector<HTMLElement>('#virtual-shell-settings')!;
  }

  function enabledSwitch(): HTMLButtonElement {
    return virtualShellSection().querySelector<HTMLButtonElement>('#virtual-shell-enabled')!;
  }

  function modeRadio(value: 'readwrite' | 'strictReadOnly'): HTMLButtonElement | null {
    return virtualShellSection().querySelector<HTMLButtonElement>(`[role="radio"][value="${value}"]`);
  }

  it('hydrates from default storage, switches modes, preserves strictReadOnly across toggle off/on, and toggles privacy reference', async () => {
    await renderChatSection(root);
    await flushMicrotasks();

    const toggleSwitch = enabledSwitch();
    expect(toggleSwitch.disabled).toBe(false);
    expect(toggleSwitch.getAttribute('aria-checked')).toBe('true');

    // 默认处于读写模式，且模式单选组按 layout="stack" 纵向排在标题与说明下方，保留完整 ARIA 关联
    const modeGroup = virtualShellSection().querySelector<HTMLElement>('[role="radiogroup"]')!;
    expect(modeGroup).not.toBeNull();
    const modeLabelId = modeGroup.getAttribute('aria-labelledby');
    const modeHintId = modeGroup.getAttribute('aria-describedby');
    expect(modeLabelId).toBeTruthy();
    expect(modeHintId).toBeTruthy();
    const modeLabel = document.getElementById(modeLabelId!)!;
    const modeHint = document.getElementById(modeHintId!)!;
    expect(modeLabel.textContent).toBe('settings.chat.virtualShell.mode.label');
    expect(modeHint.textContent).toBe('settings.chat.virtualShell.mode.readwriteHint');
    // radiogroup 应作为 SettingsRow 的直接子项与标题说明块纵向并列，而非挤进上方横向 header
    const modeRow = modeGroup.parentElement!;
    expect(modeRow.contains(modeLabel)).toBe(true);
    expect(modeGroup.previousElementSibling?.contains(modeLabel)).toBe(true);
    expect(modeGroup.previousElementSibling?.contains(modeHint)).toBe(true);
    expect(modeRadio('readwrite')?.getAttribute('aria-checked')).toBe('true');
    expect(modeRadio('strictReadOnly')?.getAttribute('aria-checked')).toBe('false');

    // 切换到严格只读模式并验证写入真实 fakeBrowser storage
    await act(async () => { modeRadio('strictReadOnly')!.click(); });
    await flushMicrotasks();
    expect(await virtualShellSettings.getValue()).toEqual({ enabled: true, strictReadOnly: true });
    expect(modeRadio('strictReadOnly')?.getAttribute('aria-checked')).toBe('true');
    expect(virtualShellSection().textContent).toContain('settings.chat.virtualShell.mode.strictReadOnlyHint');

    // 关闭总开关：隐藏模式行，同时保留已选的 strictReadOnly 偏好
    await act(async () => { enabledSwitch().click(); });
    await flushMicrotasks();
    expect(await virtualShellSettings.getValue()).toEqual({ enabled: false, strictReadOnly: true });
    expect(enabledSwitch().getAttribute('aria-checked')).toBe('false');
    expect(modeRadio('strictReadOnly')).toBeNull();

    // 重新开启总开关：恢复显示严格只读模式
    await act(async () => { enabledSwitch().click(); });
    await flushMicrotasks();
    expect(await virtualShellSettings.getValue()).toEqual({ enabled: true, strictReadOnly: true });
    expect(modeRadio('strictReadOnly')?.getAttribute('aria-checked')).toBe('true');

    // 展开与折叠隐私边界及内置命令速查
    const refToggle = virtualShellSection().querySelector<HTMLButtonElement>('[data-testid="virtual-shell-reference-toggle"]')!;
    expect(refToggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-testid="virtual-shell-reference-body"]')).toBeNull();

    await act(async () => { refToggle.click(); });
    expect(refToggle.getAttribute('aria-expanded')).toBe('true');
    expect(refToggle.getAttribute('aria-controls')).toBeTruthy();
    const refBody = document.querySelector<HTMLElement>('[data-testid="virtual-shell-reference-body"]')!;
    expect(refBody).not.toBeNull();

    // 校验所有静态命令分组与隐私条目均已渲染，且不含不可用命令
    const renderedCommands = new Set(
      Array.from(refBody.querySelectorAll('code')).map((el) => el.textContent?.trim()),
    );
    for (const group of SHELL_COMMAND_GROUPS) {
      for (const cmd of group.commands) {
        expect(renderedCommands.has(cmd), `Missing command "${cmd}" in Settings reference`).toBe(true);
      }
    }
    for (const forbidden of ['yq', 'xan', 'tar', 'sqlite3', 'python3', 'html-to-markdown']) {
      expect(renderedCommands.has(forbidden)).toBe(false);
    }

    await act(async () => { refToggle.click(); });
    expect(refToggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-testid="virtual-shell-reference-body"]')).toBeNull();
  });

  it('keeps controls disabled before hydration and when initial storage read fails', async () => {
    let resolveRead!: (value: VirtualShellSettings) => void;
    const getSpy = vi.spyOn(virtualShellSettings, 'getValue').mockImplementationOnce(
      () => new Promise<VirtualShellSettings>((resolve) => { resolveRead = resolve; }),
    );

    await renderChatSection(root);
    // 读取完成前必须禁用开关并隐藏模式行，防止默认值覆盖用户配置
    expect(enabledSwitch().disabled).toBe(true);
    expect(modeRadio('readwrite')).toBeNull();

    await act(async () => { resolveRead({ enabled: true, strictReadOnly: true }); });
    await flushMicrotasks();
    expect(enabledSwitch().disabled).toBe(false);
    expect(modeRadio('strictReadOnly')?.getAttribute('aria-checked')).toBe('true');
    getSpy.mockRestore();

    // 卸载重建并模拟读取失败：开关保持禁用
    await act(async () => root.unmount());
    root = createRoot(document.querySelector('main')!);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(virtualShellSettings, 'getValue').mockRejectedValueOnce(new Error('storage read failed'));
    await renderChatSection(root);
    await flushMicrotasks();
    expect(enabledSwitch().disabled).toBe(true);
    expect(modeRadio('readwrite')).toBeNull();
  });

  it('serializes rapid writes without clobbering fields and recovers cleanly after a write failure', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await renderChatSection(root);
    await flushMicrotasks();

    // 拦截第一次 setValue 使其延迟落盘，同时在等待期间紧接触发总开关切换
    const originalSetValue = virtualShellSettings.setValue.bind(virtualShellSettings);
    let releaseFirstWrite!: () => void;
    let writeCount = 0;
    const setSpy = vi.spyOn(virtualShellSettings, 'setValue').mockImplementation(async (val) => {
      writeCount += 1;
      if (writeCount === 1) {
        await new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
      }
      return originalSetValue(val);
    });

    await act(async () => {
      modeRadio('strictReadOnly')!.click();
      enabledSwitch().click();
    });
    // 等待第一次 getValue 完成后卡在第一次 setValue
    await flushMicrotasks();
    releaseFirstWrite();
    await flushMicrotasks(8);

    // 两次快速点击串行读改写，最终两者改动都被完整保留
    expect(await virtualShellSettings.getValue()).toEqual({ enabled: false, strictReadOnly: true });
    setSpy.mockRestore();

    // 写入失败时弹出错误 toast，且不阻塞后续再次保存
    vi.spyOn(virtualShellSettings, 'setValue').mockRejectedValueOnce(new Error('quota exceeded'));
    await act(async () => { enabledSwitch().click(); });
    await flushMicrotasks();
    expect(toastError).toHaveBeenCalledWith('errors.virtualShellSettingsSaveFailed');
    expect(await virtualShellSettings.getValue()).toEqual({ enabled: false, strictReadOnly: true });

    // 失败后下一次点击仍可正常恢复写入
    await act(async () => { enabledSwitch().click(); });
    await flushMicrotasks();
    expect(await virtualShellSettings.getValue()).toEqual({ enabled: true, strictReadOnly: true });
  });

  it('serializes overlapping cross-window writes via the Web Lock and recovers after a locked write error', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 模拟真实互斥 FIFO Web Lock 队列，验证两个独立窗口实例不会彼此覆盖字段
    const lockTails = new Map<string, Promise<void>>();
    let activeLocks = 0;
    let maxConcurrentLocks = 0;
    const requestLock = vi.fn(<T,>(name: string, cb: () => Promise<T>): Promise<T> => {
      const prev = lockTails.get(name) ?? Promise.resolve();
      const result = prev.then(async () => {
        activeLocks += 1;
        maxConcurrentLocks = Math.max(maxConcurrentLocks, activeLocks);
        try {
          return await cb();
        } finally {
          activeLocks -= 1;
        }
      });
      lockTails.set(name, result.then(() => {}, () => {}));
      return result;
    });
    vi.stubGlobal('navigator', {
      locks: { request: requestLock },
    });

    // 挂载两个独立的 ChatSection（各自持有独立的 writeChainRef），模拟侧边栏与设置页同时打开
    const secondContainer = document.createElement('section');
    document.body.appendChild(secondContainer);
    const secondRoot = createRoot(secondContainer);

    try {
      await renderChatSection(root);
      await renderChatSection(secondRoot);
      await flushMicrotasks();

      const originalSetValue = virtualShellSettings.setValue.bind(virtualShellSettings);
      let releaseFirstWrite!: () => void;
      let writeCalls = 0;
      const setSpy = vi.spyOn(virtualShellSettings, 'setValue').mockImplementation(async (val) => {
        writeCalls += 1;
        if (writeCalls === 1) {
          await new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
        }
        return originalSetValue(val);
      });

      const windowAStrictRadio = document
        .querySelector<HTMLElement>('main #virtual-shell-settings [role="radio"][value="strictReadOnly"]')!;
      const windowBEnabledSwitch = secondContainer
        .querySelector<HTMLButtonElement>('#virtual-shell-enabled')!;

      await act(async () => {
        windowAStrictRadio.click();
        windowBEnabledSwitch.click();
      });
      await flushMicrotasks();

      // 窗口 A 尚未释放锁时，窗口 B 不得提前进入 setValue
      expect(writeCalls).toBe(1);
      expect(maxConcurrentLocks).toBe(1);

      releaseFirstWrite();
      await flushMicrotasks(8);

      expect(requestLock).toHaveBeenCalledTimes(2);
      expect(requestLock).toHaveBeenNthCalledWith(1, 'cebian:virtual-shell-settings', expect.any(Function));
      expect(requestLock).toHaveBeenNthCalledWith(2, 'cebian:virtual-shell-settings', expect.any(Function));
      expect(maxConcurrentLocks).toBe(1);
      expect(await virtualShellSettings.getValue()).toEqual({ enabled: false, strictReadOnly: true });
      setSpy.mockRestore();

      // 持锁期间写入失败应弹错并释放锁，后续写入仍能正常获取锁并落盘
      vi.spyOn(virtualShellSettings, 'setValue').mockRejectedValueOnce(new Error('quota exceeded'));
      await act(async () => { windowBEnabledSwitch.click(); });
      await flushMicrotasks();
      expect(toastError).toHaveBeenCalledWith('errors.virtualShellSettingsSaveFailed');
      expect(await virtualShellSettings.getValue()).toEqual({ enabled: false, strictReadOnly: true });

      await act(async () => { windowBEnabledSwitch.click(); });
      await flushMicrotasks();
      expect(await virtualShellSettings.getValue()).toEqual({ enabled: true, strictReadOnly: true });
      expect(requestLock).toHaveBeenCalledTimes(4);
    } finally {
      await act(async () => secondRoot.unmount());
      secondContainer.remove();
    }
  });
});
