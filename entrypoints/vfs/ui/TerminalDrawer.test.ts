import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { virtualShellSettings } from '@/lib/persistence/storage';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import {
  SHELL_TERMINAL_MSG_KIND,
  type ShellTerminalRequest,
  type ShellTerminalResponse,
} from '@/lib/shell/terminal-protocol';
import { TerminalDrawer, tokenizeWorkspaceLinks } from './TerminalDrawer';

vi.mock('@/lib/i18n', () => ({
  getDisplayLanguage: () => 'en',
  t: (key: string, subs?: string[]) => (subs?.length ? `${key}(${subs.join(',')})` : key),
}));

const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

const SESSION_ID = 'aedb831e-1285-4030-bd82-8c9581b5107f';
const OTHER_SESSION_ID = '11111111-1111-4111-8111-111111111111';
const ROOT = workspaceRootForSession(SESSION_ID);

describe('tokenizeWorkspaceLinks', () => {
  it('linkifies workspace-absolute and relative file paths while preserving line suffixes and plain text', () => {
    const abs = `${ROOT}/reports/out.csv`;
    const line = `See ${abs}:42:ERROR, ./notes.md, app.log:42:ERROR, sub/data.json!, and summary.csv.`;
    const segments = tokenizeWorkspaceLinks(line, SESSION_ID, `${ROOT}/logs`);

    const links = segments.filter((s) => s.kind === 'link');
    expect(links).toEqual([
      { kind: 'link', text: abs, absPath: abs },
      { kind: 'link', text: './notes.md', absPath: `${ROOT}/logs/notes.md` },
      { kind: 'link', text: 'app.log', absPath: `${ROOT}/logs/app.log` },
      { kind: 'link', text: 'sub/data.json', absPath: `${ROOT}/logs/sub/data.json` },
      { kind: 'link', text: 'summary.csv', absPath: `${ROOT}/logs/summary.csv` },
    ]);
    expect(segments.map((s) => s.text).join('')).toBe(line);
  });

  it('never linkifies URLs, emails, protected paths, cross-session paths, dates/ratios, or dot-dot escapes', () => {
    const text = [
      'https://example.com/reports/out.csv',
      'user@example.com',
      '/home/user/.cebian/memories/note.md',
      `/workspaces/${OTHER_SESSION_ID}/secret.txt`,
      '../../etc/passwd',
      'v1.2.3',
      '2026/04/18',
      '3/5',
    ].join(' ');
    const segments = tokenizeWorkspaceLinks(text, SESSION_ID, ROOT);
    expect(segments.filter((s) => s.kind === 'link')).toEqual([]);
    expect(segments.map((s) => s.text).join('')).toBe(text);
  });
});

describe('TerminalDrawer interactive DOM behavior', () => {
  let root: Root;
  let sentRequests: ShellTerminalRequest[];
  let messageHandler: (msg: ShellTerminalRequest) => Promise<ShellTerminalResponse> | ShellTerminalResponse;

  function setInputValue(input: HTMLTextAreaElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) {
      setter.call(input, value);
    } else {
      input.value = value;
    }
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  }

  function pressKey(
    target: HTMLElement,
    key: string,
    init: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean; isComposing?: boolean; keyCode?: number } = {},
  ): void {
    const event = Object.assign(
      new window.Event('keydown', { bubbles: true, cancelable: true }),
      { key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, ...init },
    );
    target.dispatchEvent(event);
  }

  function makeMouseEvent(type: string, init: { clientY?: number; button?: number; pointerId?: number } = {}): Event {
    return Object.assign(
      new window.Event(type, { bubbles: true, cancelable: true }),
      init,
    );
  }

  beforeEach(async () => {
    fakeBrowser.reset();
    sentRequests = [];
    messageHandler = (msg) => {
      if (msg.action === 'state') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: ROOT,
            cwd: ROOT,
            relativeCwd: '',
            envKeys: [],
          },
        };
      }
      if (msg.action === 'cancel') return { ok: true };
      if (msg.action === 'reset') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: ROOT,
            cwd: ROOT,
            relativeCwd: '',
            envKeys: [],
          },
        };
      }
      return {
        ok: true,
        result: {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 5,
          cwd: ROOT,
          relativeCwd: '',
          truncated: false,
        },
      };
    };

    const { window: domWindow } = parseHTML('<html><body><main></main></body></html>');
    Object.defineProperty(domWindow, 'innerHeight', { value: 900, configurable: true });
    // linkedom 未声明 `document.oninput`，会误触发 React 19 遗留 IE9 输入 polyfill，补齐现代浏览器标准属性
    Object.defineProperty(domWindow.document, 'oninput', { value: null, configurable: true });
    for (const key of [
      'window',
      'document',
      'HTMLElement',
      'HTMLInputElement',
      'HTMLTextAreaElement',
      'HTMLButtonElement',
      'Event',
      'KeyboardEvent',
      'MouseEvent',
      'MutationObserver',
      'Node',
      'Element',
    ]) {
      vi.stubGlobal(key, domWindow[key]);
    }
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    vi.spyOn(fakeBrowser.runtime, 'sendMessage').mockImplementation(async (raw: unknown) => {
      const req = raw as ShellTerminalRequest;
      sentRequests.push(req);
      return messageHandler(req);
    });

    await virtualShellSettings.setValue({ enabled: true, strictReadOnly: false });
    const { createRoot } = await import('react-dom/client');
    root = createRoot(document.querySelector('main')!);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('prefills command without auto-executing, executes with cwd, renders outputs/chips, triggers onWorkspaceMutated and onNavigate', async () => {
    const onNavigate = vi.fn();
    const onWorkspaceMutated = vi.fn();
    const onClose = vi.fn();
    const spillPath = `${ROOT}/.shell-outputs/term-1.log`;
    const createdPath = `${ROOT}/reports/summary.csv`;
    const deletedPath = `${ROOT}/reports/old.txt`;

    messageHandler = (msg) => {
      if (msg.action === 'state') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: ROOT,
            cwd: ROOT,
            relativeCwd: '',
            envKeys: [],
          },
        };
      }
      if (msg.action === 'exec') {
        return {
          ok: true,
          result: {
            exitCode: 1,
            stdout: 'Wrote summary.csv\n',
            stderr: 'warn: 1 skipped line\n',
            durationMs: 32,
            cwd: `${ROOT}/reports`,
            relativeCwd: 'reports',
            truncated: true,
            spillPath,
            outputFilePath: createdPath,
            changedFiles: [
              { path: createdPath, kind: 'created' },
              { path: deletedPath, kind: 'deleted' },
            ],
          },
        };
      }
      return { ok: true };
    };

    await act(async () => {
      root.render(createElement(TerminalDrawer, {
        sessionId: SESSION_ID,
        onClose,
        onNavigate,
        onWorkspaceMutated,
        prefillCommand: 'grep ERROR data.csv > summary.csv',
        prefillCwd: 'reports',
        prefillNonce: 1,
      }));
    });

    // 预填只填入输入框，不自动执行 exec
    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;
    expect(input.value).toBe('grep ERROR data.csv > summary.csv');
    expect(sentRequests.filter((r) => r.action === 'exec')).toHaveLength(0);
    expect(document.querySelector('[data-testid="vfs-terminal-cwd"]')?.textContent).toBe('reports');

    // 按 Enter 执行命令
    await act(async () => {
      pressKey(input, 'Enter');
    });

    const execReq = sentRequests.find((r) => r.action === 'exec');
    expect(execReq).toMatchObject({
      kind: SHELL_TERMINAL_MSG_KIND,
      action: 'exec',
      sessionId: SESSION_ID,
      command: 'grep ERROR data.csv > summary.csv',
      cwd: 'reports',
    });

    expect(document.querySelector('[data-testid="vfs-terminal-entry-exit"]')?.textContent)
      .toBe('chat.shell.exitCode(1)');
    expect(document.querySelector('[data-testid="vfs-terminal-entry-stdout"]')?.textContent)
      .toContain('Wrote summary.csv');
    expect(document.querySelector('[data-testid="vfs-terminal-entry-stderr"]')?.textContent)
      .toContain('warn: 1 skipped line');
    expect(onWorkspaceMutated).toHaveBeenCalledTimes(1);

    // 点击 stdout 中的链接化路径、spill 日志、输出芯片与变更芯片均回调 onNavigate
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="terminal-output-link"]')!.click();
    });
    expect(onNavigate).toHaveBeenLastCalledWith(createdPath);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="vfs-terminal-spill-link"]')!.click();
    });
    expect(onNavigate).toHaveBeenLastCalledWith(spillPath);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="vfs-terminal-output-chip"]')!.click();
    });
    expect(onNavigate).toHaveBeenLastCalledWith(createdPath);

    // 删除文件芯片只渲染非链接删除线标签，不渲染死链按钮
    expect(document.querySelectorAll('[data-testid="vfs-terminal-changed-chip"]')).toHaveLength(1);
    expect(document.querySelector('[data-testid="vfs-terminal-changed-label"]')?.textContent)
      .toContain('reports/old.txt');

    // 客户端内置 clear 立即清屏且不发起 IPC
    const execCountBeforeClear = sentRequests.filter((r) => r.action === 'exec').length;
    await act(async () => {
      setInputValue(input, 'clear');
    });
    await act(async () => {
      pressKey(input, 'Enter');
    });
    expect(sentRequests.filter((r) => r.action === 'exec')).toHaveLength(execCountBeforeClear);
    expect(document.querySelectorAll('[data-testid="vfs-terminal-entry"]')).toHaveLength(0);
  });

  it('supports ArrowUp/ArrowDown history with draft preservation and Tab path completion', async () => {
    const listDir = vi.fn(async () => [
      { name: 'alpha-1.txt', isDir: false },
      { name: 'alpha-2.txt', isDir: false },
      { name: 'beta', isDir: true },
    ]);

    await act(async () => {
      root.render(createElement(TerminalDrawer, {
        sessionId: SESSION_ID,
        onClose: vi.fn(),
        onNavigate: vi.fn(),
        onWorkspaceMutated: vi.fn(),
        listDir,
      }));
    });

    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;

    // 执行两条历史命令
    await act(async () => { setInputValue(input, 'echo one'); });
    await act(async () => { pressKey(input, 'Enter'); });
    await act(async () => { setInputValue(input, 'echo two'); });
    await act(async () => { pressKey(input, 'Enter'); });

    // 输入草稿并按 ↑/↓ 翻阅历史，回到底部恢复草稿
    await act(async () => { setInputValue(input, 'draft cmd'); });
    await act(async () => { pressKey(input, 'ArrowUp'); });
    expect(input.value).toBe('echo two');
    await act(async () => { pressKey(input, 'ArrowUp'); });
    expect(input.value).toBe('echo one');
    await act(async () => { pressKey(input, 'ArrowDown'); });
    expect(input.value).toBe('echo two');
    await act(async () => { pressKey(input, 'ArrowDown'); });
    expect(input.value).toBe('draft cmd');

    // Tab 唯一命中目录补全
    await act(async () => { setInputValue(input, 'ls be'); });
    await act(async () => { pressKey(input, 'Tab'); });
    expect(input.value).toBe('ls beta/');
    expect(document.querySelector('[data-testid="vfs-terminal-candidates"]')).toBeNull();

    // Tab 多命中补齐公共前缀并展示候选列表
    await act(async () => { setInputValue(input, 'cat al'); });
    await act(async () => { pressKey(input, 'Tab'); });
    expect(input.value).toBe('cat alpha-');
    const candText = document.querySelector('[data-testid="vfs-terminal-candidates"]')?.textContent ?? '';
    expect(candText).toContain('alpha-1.txt');
    expect(candText).toContain('alpha-2.txt');
  });

  it('cancels running command on Ctrl+C, handles reset sandbox, strictReadOnly, disabled, and securityBlocked', async () => {
    const toastSuccess = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const deferredExec = Promise.withResolvers<ShellTerminalResponse>();

    messageHandler = (msg) => {
      if (msg.action === 'state') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: true,
            workspaceRoot: ROOT,
            cwd: `${ROOT}/sub`,
            relativeCwd: 'sub',
            envKeys: ['FOO'],
          },
        };
      }
      if (msg.action === 'exec') {
        if (msg.command === 'sleep 10') return deferredExec.promise;
        return {
          ok: false,
          error: 'Shell security violation (readonly-write): write denied',
          securityBlocked: true,
        };
      }
      if (msg.action === 'reset') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: true,
            workspaceRoot: ROOT,
            cwd: ROOT,
            relativeCwd: '',
            envKeys: [],
          },
        };
      }
      return { ok: true };
    };

    await act(async () => {
      root.render(createElement(TerminalDrawer, {
        sessionId: SESSION_ID,
        onClose: vi.fn(),
        onNavigate: vi.fn(),
        onWorkspaceMutated: vi.fn(),
      }));
    });

    // 严格只读徽章与当前 cwd 显示
    expect(document.querySelector('[data-testid="vfs-terminal-readonly-badge"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="vfs-terminal-cwd"]')?.textContent).toBe('sub');

    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;
    await act(async () => { setInputValue(input, 'sleep 10'); });
    await act(async () => { pressKey(input, 'Enter'); });

    const execReq = sentRequests.find((r) => r.action === 'exec')!;
    expect(execReq.action).toBe('exec');

    // IME 组词中的 Ctrl+C 不得触发取消
    await act(async () => {
      pressKey(input, 'c', { ctrlKey: true, isComposing: true });
      pressKey(input, 'c', { ctrlKey: true, keyCode: 229 });
    });
    expect(sentRequests.filter((r) => r.action === 'cancel')).toHaveLength(0);

    // 运行中按 Ctrl+C 仅发送 1 次 cancel 请求（不得在 input 与 container 重复派发）
    await act(async () => {
      pressKey(input, 'c', { ctrlKey: true });
    });
    const cancelRequests = sentRequests.filter((r) => r.action === 'cancel');
    expect(cancelRequests).toHaveLength(1);
    expect(cancelRequests[0]).toEqual({
      kind: SHELL_TERMINAL_MSG_KIND,
      action: 'cancel',
      requestId: execReq.action === 'exec' ? execReq.requestId : '',
    });

    await act(async () => {
      deferredExec.resolve({ ok: false, error: 'Command cancelled by user.', cancelled: true });
    });
    expect(document.querySelector('[data-testid="vfs-terminal-entry-cancelled"]')).not.toBeNull();

    // 触发安全策略拦截错误卡片
    await act(async () => { setInputValue(input, 'echo x > a.txt'); });
    await act(async () => { pressKey(input, 'Enter'); });
    const errEl = document.querySelector('[data-testid="vfs-terminal-entry-error"]')!;
    expect(errEl.getAttribute('data-security-blocked')).toBe('true');
    expect(errEl.textContent).toContain('vfs.terminal.securityBlocked');

    // 点击重置沙箱 → cwd 回落 / 且弹出成功 toast
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="vfs-terminal-reset"]')!.click();
    });
    expect(document.querySelector('[data-testid="vfs-terminal-cwd"]')?.textContent).toBe('/');
    expect(toastSuccess).toHaveBeenCalledWith('vfs.terminal.resetSuccess');

    // 响应设置中停用沙箱，立即显示停用横幅并禁用输入
    await act(async () => {
      await virtualShellSettings.setValue({ enabled: false, strictReadOnly: false });
    });
    expect(document.querySelector('[data-testid="vfs-terminal-disabled-banner"]')).not.toBeNull();
    expect(input.disabled).toBe(true);
  });

  it('clamps resize drag height between min (180px) and 65vh', async () => {
    await act(async () => {
      root.render(createElement(TerminalDrawer, {
        sessionId: SESSION_ID,
        onClose: vi.fn(),
        onNavigate: vi.fn(),
        onWorkspaceMutated: vi.fn(),
        defaultHeight: 280,
      }));
    });

    const drawer = document.querySelector<HTMLElement>('[data-testid="vfs-terminal-drawer"]')!;
    const handle = document.querySelector<HTMLElement>('[data-testid="vfs-terminal-resize"]')!;
    expect(drawer.style.height).toBe('280px');

    // 向上拖超上限 → 钳制到 floor(900 * 0.65) = 585px
    await act(async () => {
      handle.dispatchEvent(makeMouseEvent('mousedown', { clientY: 600 }));
      window.dispatchEvent(makeMouseEvent('mousemove', { clientY: 50 }));
      window.dispatchEvent(makeMouseEvent('mouseup'));
    });
    expect(drawer.style.height).toBe('585px');

    // 向下拖破下限 → 钳制到 180px
    await act(async () => {
      handle.dispatchEvent(makeMouseEvent('mousedown', { clientY: 300 }));
      window.dispatchEvent(makeMouseEvent('mousemove', { clientY: 900 }));
      window.dispatchEvent(makeMouseEvent('mouseup'));
    });
    expect(drawer.style.height).toBe('180px');
  });

  it('re-applies prefillCommand when prefillNonce increments and cancels in-flight command on unmount', async () => {
    const deferredExec = Promise.withResolvers<ShellTerminalResponse>();
    messageHandler = (msg) => {
      if (msg.action === 'state') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: ROOT,
            cwd: ROOT,
            relativeCwd: '',
            envKeys: [],
          },
        };
      }
      if (msg.action === 'exec') return deferredExec.promise;
      return { ok: true };
    };

    await act(async () => {
      root.render(createElement(TerminalDrawer, {
        sessionId: SESSION_ID,
        onClose: vi.fn(),
        onNavigate: vi.fn(),
        onWorkspaceMutated: vi.fn(),
        prefillCommand: 'ls -la',
        prefillNonce: 1,
      }));
    });
    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;
    expect(input.value).toBe('ls -la');

    // 用户清空输入框后再次收到相同命令的新 nonce，仍应重新预填且不自动执行
    await act(async () => { setInputValue(input, ''); });
    expect(input.value).toBe('');
    await act(async () => {
      root.render(createElement(TerminalDrawer, {
        sessionId: SESSION_ID,
        onClose: vi.fn(),
        onNavigate: vi.fn(),
        onWorkspaceMutated: vi.fn(),
        prefillCommand: 'ls -la',
        prefillNonce: 2,
      }));
    });
    expect(input.value).toBe('ls -la');
    expect(sentRequests.filter((r) => r.action === 'exec')).toHaveLength(0);

    // 启动命令后直接卸载抽屉，必须自动通知后台取消该请求
    await act(async () => { pressKey(input, 'Enter'); });
    const execReq = sentRequests.find((r) => r.action === 'exec');
    expect(execReq?.action).toBe('exec');

    await act(async () => { root.unmount(); });
    expect(sentRequests).toContainEqual({
      kind: SHELL_TERMINAL_MSG_KIND,
      action: 'cancel',
      requestId: execReq?.action === 'exec' ? execReq.requestId : '',
    });

    // 重新挂一个空 root 供 afterEach 正常 unmount
    const { createRoot } = await import('react-dom/client');
    root = createRoot(document.querySelector('main')!);
  });

  it('preserves multi-line commands, ignores IME Enter / Shift+Enter, distinguishes real errors mentioning cancel, and handles pointer resize & partial-write mutation', async () => {
    const onWorkspaceMutated = vi.fn();
    const onPrefillConsumed = vi.fn();
    const deferredState = Promise.withResolvers<ShellTerminalResponse>();
    const multilineCmd = 'for f in *.csv; do\n  wc -l "$f"\ndone';

    messageHandler = (msg) => {
      if (msg.action === 'state') return deferredState.promise;
      if (msg.action === 'exec') {
        if (msg.command === 'bad-dir') {
          return { ok: false, error: 'Working directory does not exist: /workspaces/x/cancel-dir' };
        }
        return {
          ok: false,
          error: 'Command cancelled by user.',
          cancelled: true,
          mutated: true,
        };
      }
      return { ok: true };
    };

    await act(async () => {
      root.render(createElement(TerminalDrawer, {
        sessionId: SESSION_ID,
        onClose: vi.fn(),
        onNavigate: vi.fn(),
        onWorkspaceMutated,
        prefillCommand: multilineCmd,
        prefillNonce: 1,
        onPrefillConsumed,
      }));
    });

    // 1. 多行预填命令保留换行符且回调 onPrefillConsumed
    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;
    expect(input.value).toBe(multilineCmd);
    expect(onPrefillConsumed).toHaveBeenCalledTimes(1);

    // 2. IME 组词中的 Enter 与 Shift+Enter 不得触发提交
    await act(async () => { pressKey(input, 'Enter', { isComposing: true }); });
    await act(async () => { pressKey(input, 'Enter', { keyCode: 229 }); });
    await act(async () => { pressKey(input, 'Enter', { shiftKey: true }); });
    expect(sentRequests.filter((r) => r.action === 'exec')).toHaveLength(0);

    // 3. 含 "cancel" 字样的普通报错（cancelled 未置 true）必须渲染为 error 而非 cancelled
    await act(async () => { setInputValue(input, 'bad-dir'); });
    await act(async () => { pressKey(input, 'Enter'); });
    const errEntry = document.querySelector('[data-testid="vfs-terminal-entry"]')!;
    expect(errEntry.getAttribute('data-status')).toBe('error');
    expect(document.querySelector('[data-testid="vfs-terminal-entry-error"]')?.textContent)
      .toContain('cancel-dir');

    // 4. 取消前发生部分写入（mutated: true）仍必须触发 onWorkspaceMutated()
    await act(async () => { setInputValue(input, 'echo x > a.txt && sleep 5'); });
    await act(async () => { pressKey(input, 'Enter'); });
    expect(onWorkspaceMutated).toHaveBeenCalledTimes(1);

    // 5. Pointer 事件拖拽调高正常生效、挂载防 iframe 抢事件遮罩并在松手后清理遮罩与 userSelect
    const drawer = document.querySelector<HTMLElement>('[data-testid="vfs-terminal-drawer"]')!;
    const handle = document.querySelector<HTMLElement>('[data-testid="vfs-terminal-resize"]')!;
    expect(document.querySelector('[data-testid="vfs-terminal-resize-shield"]')).toBeNull();
    await act(async () => {
      handle.dispatchEvent(makeMouseEvent('pointerdown', { clientY: 500 }));
    });
    expect(document.body.style.userSelect).toBe('none');
    expect(document.querySelector('[data-testid="vfs-terminal-resize-shield"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(makeMouseEvent('pointermove', { clientY: 400 }));
      window.dispatchEvent(makeMouseEvent('pointerup'));
    });
    expect(drawer.style.height).toBe('380px');
    expect(document.body.style.userSelect).toBe('');
    expect(document.querySelector('[data-testid="vfs-terminal-resize-shield"]')).toBeNull();

    // 6. watch 先推送 enabled: false 后，迟到的初始 state 快照不得覆盖回 enabled: true
    await act(async () => {
      await virtualShellSettings.setValue({ enabled: false, strictReadOnly: false });
    });
    await act(async () => {
      deferredState.resolve({
        ok: true,
        state: {
          enabled: true,
          strictReadOnly: false,
          workspaceRoot: ROOT,
          cwd: ROOT,
          relativeCwd: '',
          envKeys: [],
        },
      });
    });
    expect(document.querySelector('[data-testid="vfs-terminal-disabled-banner"]')).not.toBeNull();
    expect(input.disabled).toBe(true);
  });

  it('prevents stale mount-time state RPC from overwriting newer exec, disabled, or reset state', async () => {
    // 场景 1：exec 先切换 cwd 到 reports，随后迟到的初始 state 快照（cwd=/）不得覆盖 reports
    const deferredState1 = Promise.withResolvers<ShellTerminalResponse>();
    messageHandler = (msg) => {
      if (msg.action === 'state') return deferredState1.promise;
      if (msg.action === 'exec') {
        return {
          ok: true,
          result: {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 2,
            cwd: `${ROOT}/reports`,
            relativeCwd: 'reports',
            truncated: false,
          },
        };
      }
      return { ok: true };
    };

    await act(async () => {
      root.render(createElement(TerminalDrawer, {
        sessionId: SESSION_ID,
        onClose: vi.fn(),
        onNavigate: vi.fn(),
        onWorkspaceMutated: vi.fn(),
      }));
    });
    const input1 = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;
    await act(async () => { setInputValue(input1, 'cd reports'); });
    await act(async () => { pressKey(input1, 'Enter'); });
    expect(document.querySelector('[data-testid="vfs-terminal-cwd"]')?.textContent).toBe('reports');

    await act(async () => {
      deferredState1.resolve({
        ok: true,
        state: {
          enabled: true,
          strictReadOnly: false,
          workspaceRoot: ROOT,
          cwd: ROOT,
          relativeCwd: '',
          envKeys: [],
        },
      });
    });
    expect(document.querySelector('[data-testid="vfs-terminal-cwd"]')?.textContent).toBe('reports');

    // 场景 2：exec 返回 disabled: true 后，迟到的初始 state（enabled: true）不得覆写回启用态
    await act(async () => root.unmount());
    const { createRoot } = await import('react-dom/client');
    root = createRoot(document.querySelector('main')!);
    const deferredState2 = Promise.withResolvers<ShellTerminalResponse>();
    messageHandler = (msg) => {
      if (msg.action === 'state') return deferredState2.promise;
      if (msg.action === 'exec') {
        return { ok: false, error: 'Virtual shell sandbox is disabled in Settings.', disabled: true };
      }
      return { ok: true };
    };
    await act(async () => {
      root.render(createElement(TerminalDrawer, {
        sessionId: SESSION_ID,
        onClose: vi.fn(),
        onNavigate: vi.fn(),
        onWorkspaceMutated: vi.fn(),
      }));
    });
    const input2 = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;
    await act(async () => { setInputValue(input2, 'ls'); });
    await act(async () => { pressKey(input2, 'Enter'); });
    expect(document.querySelector('[data-testid="vfs-terminal-disabled-banner"]')).not.toBeNull();
    await act(async () => {
      deferredState2.resolve({
        ok: true,
        state: {
          enabled: true,
          strictReadOnly: false,
          workspaceRoot: ROOT,
          cwd: `${ROOT}/stale`,
          relativeCwd: 'stale',
          envKeys: [],
        },
      });
    });
    expect(document.querySelector('[data-testid="vfs-terminal-disabled-banner"]')).not.toBeNull();
    expect(input2.disabled).toBe(true);

    // 场景 3：reset 完成后，迟到的初始 state（含旧 cwd）不得覆盖 reset 结果
    await act(async () => root.unmount());
    root = createRoot(document.querySelector('main')!);
    vi.spyOn(toast, 'success').mockImplementation(() => '');
    const deferredState3 = Promise.withResolvers<ShellTerminalResponse>();
    messageHandler = (msg) => {
      if (msg.action === 'state') return deferredState3.promise;
      if (msg.action === 'reset') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: ROOT,
            cwd: ROOT,
            relativeCwd: '',
            envKeys: [],
          },
        };
      }
      return { ok: true };
    };
    await act(async () => {
      root.render(createElement(TerminalDrawer, {
        sessionId: SESSION_ID,
        onClose: vi.fn(),
        onNavigate: vi.fn(),
        onWorkspaceMutated: vi.fn(),
      }));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="vfs-terminal-reset"]')!.click();
    });
    await act(async () => {
      deferredState3.resolve({
        ok: true,
        state: {
          enabled: true,
          strictReadOnly: false,
          workspaceRoot: ROOT,
          cwd: `${ROOT}/old-dir`,
          relativeCwd: 'old-dir',
          envKeys: ['OLD'],
        },
      });
    });
    expect(document.querySelector('[data-testid="vfs-terminal-cwd"]')?.textContent).toBe('/');
  });

  it('ignores non-primary resize buttons, captures/releases pointer across iframe drags, guards isResetting, and applies setSelectionRange post-commit', async () => {
    const deferredReset = Promise.withResolvers<ShellTerminalResponse>();
    const listDir = vi.fn(async () => [{ name: 'beta', isDir: true }]);

    messageHandler = (msg) => {
      if (msg.action === 'state') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: ROOT,
            cwd: ROOT,
            relativeCwd: '',
            envKeys: [],
          },
        };
      }
      if (msg.action === 'reset') return deferredReset.promise;
      return { ok: true };
    };

    const selectionCalls: Array<{ valueAtCall: string; start: number; end: number }> = [];
    const origProto = window.HTMLTextAreaElement.prototype;
    const origSetSelectionRange = Object.getOwnPropertyDescriptor(origProto, 'setSelectionRange');
    Object.defineProperty(origProto, 'setSelectionRange', {
      configurable: true,
      writable: true,
      value(this: HTMLTextAreaElement, start: number, end: number) {
        selectionCalls.push({ valueAtCall: this.value, start, end });
      },
    });

    try {
      await act(async () => {
        root.render(createElement(TerminalDrawer, {
          sessionId: SESSION_ID,
          onClose: vi.fn(),
          onNavigate: vi.fn(),
          onWorkspaceMutated: vi.fn(),
          prefillCommand: 'ls -la',
          prefillNonce: 1,
          defaultHeight: 280,
          listDir,
        }));
      });

      // 1. 预填的光标落位发生在 input.value 已提交到 DOM 之后
      expect(selectionCalls).toContainEqual({ valueAtCall: 'ls -la', start: 6, end: 6 });

      // 2. Tab 补全的光标落位同样发生在 DOM value 提交之后
      const input = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;
      selectionCalls.length = 0;
      await act(async () => { setInputValue(input, 'ls be'); });
      await act(async () => { pressKey(input, 'Tab'); });
      expect(input.value).toBe('ls beta/');
      expect(selectionCalls).toEqual([{ valueAtCall: 'ls beta/', start: 8, end: 8 }]);

      // 3. 右键（button: 2）不得触发 mousedown 或 pointerdown 拖拽
      const drawer = document.querySelector<HTMLElement>('[data-testid="vfs-terminal-drawer"]')!;
      const handle = document.querySelector<HTMLElement>('[data-testid="vfs-terminal-resize"]')!;
      await act(async () => {
        handle.dispatchEvent(makeMouseEvent('mousedown', { clientY: 500, button: 2 }));
        window.dispatchEvent(makeMouseEvent('mousemove', { clientY: 300 }));
        window.dispatchEvent(makeMouseEvent('mouseup'));
      });
      expect(drawer.style.height).toBe('280px');
      expect(document.body.style.userSelect).toBe('');

      await act(async () => {
        handle.dispatchEvent(makeMouseEvent('pointerdown', { clientY: 500, button: 2, pointerId: 7 }));
        window.dispatchEvent(makeMouseEvent('pointermove', { clientY: 300 }));
        window.dispatchEvent(makeMouseEvent('pointerup'));
      });
      expect(drawer.style.height).toBe('280px');
      expect(document.body.style.userSelect).toBe('');

      // 4. 左键指针拖拽捕获指针，并在 lostpointercapture / window blur 时干净释放
      const setPointerCapture = vi.fn();
      const releasePointerCapture = vi.fn();
      const hasPointerCapture = vi.fn(() => true);
      Object.assign(handle, { setPointerCapture, releasePointerCapture, hasPointerCapture });

      await act(async () => {
        handle.dispatchEvent(makeMouseEvent('pointerdown', { clientY: 500, button: 0, pointerId: 9 }));
        expect(setPointerCapture).toHaveBeenCalledWith(9);
        // 另一根指针（pointerId: 12）的移动/抬起不得干扰或提前结束 pointerId: 9 的拖拽
        window.dispatchEvent(makeMouseEvent('pointermove', { clientY: 200, pointerId: 12 }));
        window.dispatchEvent(makeMouseEvent('pointerup', { pointerId: 12 }));
        expect(drawer.style.height).toBe('280px');
        expect(releasePointerCapture).not.toHaveBeenCalled();

        window.dispatchEvent(makeMouseEvent('pointermove', { clientY: 420, pointerId: 9 }));
        handle.dispatchEvent(makeMouseEvent('lostpointercapture', { pointerId: 9 }));
      });
      expect(drawer.style.height).toBe('360px');
      expect(releasePointerCapture).toHaveBeenCalledWith(9);
      expect(document.body.style.userSelect).toBe('');

      // blur 同样会收尾拖拽态，后续 pointermove 不再改变高度
      await act(async () => {
        handle.dispatchEvent(makeMouseEvent('pointerdown', { clientY: 500, button: 0, pointerId: 10 }));
        window.dispatchEvent(new window.Event('blur'));
        window.dispatchEvent(makeMouseEvent('pointermove', { clientY: 200 }));
      });
      expect(drawer.style.height).toBe('360px');
      expect(document.body.style.userSelect).toBe('');

      // 5. reset 进行中（isResetting）禁用 Run 按钮与示例芯片，且阻塞 Enter 提交与 Tab 补全
      const listDirCallsBeforeReset = listDir.mock.calls.length;
      const execCallsBeforeReset = sentRequests.filter((r) => r.action === 'exec').length;
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="vfs-terminal-reset"]')!.click();
      });
      const runBtn = document.querySelector<HTMLButtonElement>('[data-testid="vfs-terminal-run"]')!;
      expect(runBtn.disabled).toBe(true);
      const exampleChips = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[data-testid="vfs-terminal-empty"] button'),
      );
      expect(exampleChips.length).toBeGreaterThan(0);
      expect(exampleChips.every((btn) => btn.disabled)).toBe(true);

      await act(async () => {
        pressKey(input, 'Enter');
        pressKey(input, 'Tab');
      });
      expect(sentRequests.filter((r) => r.action === 'exec')).toHaveLength(execCallsBeforeReset);
      expect(listDir.mock.calls.length).toBe(listDirCallsBeforeReset);

      vi.spyOn(toast, 'success').mockImplementation(() => '');
      await act(async () => {
        deferredReset.resolve({
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: ROOT,
            cwd: ROOT,
            relativeCwd: '',
            envKeys: [],
          },
        });
      });
      expect(runBtn.disabled).toBe(false);
    } finally {
      if (origSetSelectionRange) {
        Object.defineProperty(origProto, 'setSelectionRange', origSetSelectionRange);
      } else {
        delete (origProto as { setSelectionRange?: unknown }).setSelectionRange;
      }
    }
  });

  it('invalidates in-flight Tab completion on reset/example-chip click, preserves watched settings across reset, and handles CRLF prefill re-application cleanly', async () => {
    vi.spyOn(toast, 'success').mockImplementation(() => '');
    const deferredListDir1 = Promise.withResolvers<Array<{ name: string; isDir: boolean }>>();
    const deferredListDir2 = Promise.withResolvers<Array<{ name: string; isDir: boolean }>>();
    let listDirCall = 0;
    const listDir = vi.fn(() => {
      listDirCall += 1;
      return listDirCall === 1 ? deferredListDir1.promise : deferredListDir2.promise;
    });
    const deferredReset = Promise.withResolvers<ShellTerminalResponse>();

    messageHandler = (msg) => {
      if (msg.action === 'state') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: ROOT,
            cwd: ROOT,
            relativeCwd: '',
            envKeys: [],
          },
        };
      }
      if (msg.action === 'reset') return deferredReset.promise;
      return {
        ok: true,
        result: {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 2,
          cwd: ROOT,
          relativeCwd: '',
          truncated: false,
        },
      };
    };

    const selectionCalls: Array<{ valueAtCall: string; start: number; end: number }> = [];
    const origProto = window.HTMLTextAreaElement.prototype;
    const origSetSelectionRange = Object.getOwnPropertyDescriptor(origProto, 'setSelectionRange');
    Object.defineProperty(origProto, 'setSelectionRange', {
      configurable: true,
      writable: true,
      value(this: HTMLTextAreaElement, start: number, end: number) {
        selectionCalls.push({ valueAtCall: this.value, start, end });
      },
    });

    try {
      await act(async () => {
        root.render(createElement(TerminalDrawer, {
          sessionId: SESSION_ID,
          onClose: vi.fn(),
          onNavigate: vi.fn(),
          onWorkspaceMutated: vi.fn(),
          listDir,
        }));
      });

      const input = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;

      // 1. Tab 补全在途时点击示例芯片：迟到的补全结果不得覆盖芯片填入的命令
      await act(async () => { setInputValue(input, 'ls be'); });
      await act(async () => { pressKey(input, 'Tab'); });
      const firstChip = document.querySelector<HTMLButtonElement>('[data-testid="vfs-terminal-empty"] button')!;
      await act(async () => { firstChip.click(); });
      expect(input.value).toBe('ls -la');
      await act(async () => {
        deferredListDir1.resolve([{ name: 'beta', isDir: true }]);
      });
      expect(input.value).toBe('ls -la');
      expect(document.querySelector('[data-testid="vfs-terminal-candidates"]')).toBeNull();

      // 先执行一条命令以便后续测试 ArrowUp 历史回溯
      await act(async () => { pressKey(input, 'Enter'); });

      // 2. 相同 CRLF prefillCommand 递增 prefillNonce 时（模拟浏览器 textarea 把 \r\n 规范化为 \n），
      //    仍应直接定位光标且不得遗留悬空 pendingCursorRef 干扰后续 ArrowUp 历史回溯
      const crlfCmd = 'echo a\r\necho b';
      let normalizedDomValue = input.value;
      const origInstanceValue = Object.getOwnPropertyDescriptor(input, 'value');
      Object.defineProperty(input, 'value', {
        configurable: true,
        get() {
          return normalizedDomValue;
        },
        set(v: string) {
          normalizedDomValue = String(v).replace(/\r\n?/g, '\n');
        },
      });
      try {
        await act(async () => {
          root.render(createElement(TerminalDrawer, {
            sessionId: SESSION_ID,
            onClose: vi.fn(),
            onNavigate: vi.fn(),
            onWorkspaceMutated: vi.fn(),
            prefillCommand: crlfCmd,
            prefillNonce: 1,
            listDir,
          }));
        });
        expect(input.value).toBe('echo a\necho b');
        selectionCalls.length = 0;

        await act(async () => {
          root.render(createElement(TerminalDrawer, {
            sessionId: SESSION_ID,
            onClose: vi.fn(),
            onNavigate: vi.fn(),
            onWorkspaceMutated: vi.fn(),
            prefillCommand: crlfCmd,
            prefillNonce: 2,
            listDir,
          }));
        });
        expect(selectionCalls).toEqual([{ valueAtCall: 'echo a\necho b', start: 13, end: 13 }]);

        // 紧接着按 ArrowUp 切回历史命令时，不得再次触发残留的 setSelectionRange
        selectionCalls.length = 0;
        await act(async () => { pressKey(input, 'ArrowUp'); });
        expect(input.value).toBe('ls -la');
        expect(selectionCalls).toEqual([]);
      } finally {
        if (origInstanceValue) {
          Object.defineProperty(input, 'value', origInstanceValue);
        } else {
          delete (input as { value?: unknown }).value;
        }
      }

      // 3. Tab 补全在途时触发 reset，同时 watch 推送 enabled: false：
      //    (a) 迟到的 Tab 补全被作废；(b) reset 返回的旧 enabled: true 不得覆写 watch 的最新停用态
      await act(async () => { setInputValue(input, 'cat be'); });
      await act(async () => { pressKey(input, 'Tab'); });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="vfs-terminal-reset"]')!.click();
      });
      await act(async () => {
        deferredListDir2.resolve([{ name: 'beta', isDir: true }]);
      });
      expect(input.value).toBe('cat be');

      await act(async () => {
        await virtualShellSettings.setValue({ enabled: false, strictReadOnly: true });
      });
      await act(async () => {
        deferredReset.resolve({
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: ROOT,
            cwd: ROOT,
            relativeCwd: '',
            envKeys: [],
          },
        });
      });
      expect(document.querySelector('[data-testid="vfs-terminal-disabled-banner"]')).not.toBeNull();
      expect(input.disabled).toBe(true);
    } finally {
      if (origSetSelectionRange) {
        Object.defineProperty(origProto, 'setSelectionRange', origSetSelectionRange);
      } else {
        delete (origProto as { setSelectionRange?: unknown }).setSelectionRange;
      }
    }
  });
});

describe('Toolbar terminal toggle visibility', () => {
  it('renders terminal toggle with aria-pressed in any non-local VFS directory', async () => {
    const { window: domWindow } = parseHTML('<html><body></body></html>');
    vi.stubGlobal('window', domWindow);
    try {
      const { Toolbar } = await import('./Toolbar');
      const renderToolbar = (view: Parameters<typeof Toolbar>[0]['view'], terminalOpen: boolean) =>
        renderToStaticMarkup(
          createElement(
            TooltipProvider,
            null,
            createElement(Toolbar, {
              view,
              onModeChange: vi.fn(),
              isDownloading: false,
              onDownload: vi.fn(),
              terminalOpen,
              onToggleTerminal: vi.fn(),
            }),
          ),
        );

      const workspaceOpenHtml = renderToolbar({ kind: 'dir', path: ROOT, entries: [] }, true);
      expect(workspaceOpenHtml).toContain('data-testid="vfs-toolbar-terminal-toggle"');
      expect(workspaceOpenHtml).toContain('aria-pressed="true"');

      const workspaceSubClosedHtml = renderToolbar({ kind: 'dir', path: `${ROOT}/reports`, entries: [] }, false);
      expect(workspaceSubClosedHtml).toContain('data-testid="vfs-toolbar-terminal-toggle"');
      expect(workspaceSubClosedHtml).toContain('aria-pressed="false"');

      // 非会话目录也显示终端开关（使用独立终端）
      for (const globalView of [
        { kind: 'dir' as const, path: '/', entries: [] },
        { kind: 'dir' as const, path: '/workspaces', entries: [] },
        { kind: 'dir' as const, path: '/uploads', entries: [] },
      ]) {
        expect(renderToolbar(globalView, false)).toContain('data-testid="vfs-toolbar-terminal-toggle"');
      }
      // 本地附件视图绝不显示终端开关
      expect(renderToolbar({ kind: 'dir' as const, path: ROOT, entries: [], local: {} }, false))
        .not.toContain('data-testid="vfs-toolbar-terminal-toggle"');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
