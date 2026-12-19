import 'fake-indexeddb/auto';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { virtualShellSettings } from '@/lib/persistence/storage';
import { vfs } from '@/lib/persistence/vfs';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import {
  GLOBAL_TERMINAL_SESSION_ID,
  SHELL_TERMINAL_MSG_KIND,
  type ShellTerminalRequest,
  type ShellTerminalResponse,
} from '@/lib/shell/terminal-protocol';

const fileViewLifecycle = {
  mounts: [] as Array<{ type: string; path: string }>,
  unmounts: [] as Array<{ type: string; path: string }>,
};

// FileEditor 是 FileView 的编辑宿主：按 path 保持挂载（key=path），外部变更经 vfs
// 广播原地对齐，不随静默刷新重挂。探针每个 path 记一次挂载；卸载不计——编辑会话
// 的连续性由"同 path 不重复挂载"表达，与 FileView 按 refreshVersion 重挂的语义相对。
vi.mock('./ui/FileEditor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ui/FileEditor')>();
  const { useEffect } = await import('react');
  return {
    FileEditor(props: Parameters<typeof actual.FileEditor>[0]) {
      useEffect(() => {
        const entry = { type: props.media.type, path: props.path };
        if (!fileViewLifecycle.mounts.some((m) => m.path === props.path)) {
          fileViewLifecycle.mounts.push(entry);
        }
      }, []);
      return actual.FileEditor(props);
    },
  };
});

// linkedom 没有 CodeMirror 需要的完整 DOM 观测 API；集成测试用轻量占位编辑器，
// 编辑行为本身由 CodeMirror 自己的测试与人工验收覆盖。
vi.mock('@/components/editor/CodeMirrorEditor', () => ({
  CodeMirrorEditor({ value, onChange, readOnly }: { value: string; onChange: (v: string) => void; readOnly?: boolean }) {
    return createElement('textarea', {
      'data-testid': 'vfs-source-editor',
      value,
      readOnly,
      onChange: (event: { target: { value: string } }) => onChange(event.target.value),
    });
  },
}));

const pdfLoaderMock = vi.fn();
const parseOfficeDocumentMock = vi.fn();

vi.mock('@/lib/content/pdf-loader', () => ({
  loadPdfJs: () => pdfLoaderMock(),
}));

vi.mock('@/lib/content/parse-office-document', () => ({
  parseOfficeDocument: (...args: unknown[]) => parseOfficeDocumentMock(...args),
}));

vi.mock('./ui/FileView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ui/FileView')>();
  const { useEffect } = await import('react');
  return {
    FileView(props: Parameters<typeof actual.FileView>[0]) {
      useEffect(() => {
        const entry = { type: props.media.type, path: props.path };
        fileViewLifecycle.mounts.push(entry);
        return () => {
          fileViewLifecycle.unmounts.push(entry);
        };
      }, []);
      return actual.FileView(props);
    },
  };
});

vi.mock('@/lib/i18n', () => ({
  getDisplayLanguage: () => 'en',
  getUiLanguage: () => 'en',
  t: (key: string, subs?: string[]) => (subs?.length ? `${key}(${subs.join(',')})` : key),
}));

vi.mock('@/hooks/useDocumentTheme', () => ({
  useDocumentTheme: () => ({ theme: 'light', resolved: 'light', ready: true, setTheme: vi.fn() }),
}));

vi.mock('@/components/ui/sonner', () => ({
  Toaster: () => null,
}));

const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const ROOT_A = workspaceRootForSession(SESSION_A);
const ROOT_B = workspaceRootForSession(SESSION_B);

async function flushUi(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

/** 轮询等待异步懒加载（如 `React.lazy` 的 `MarkdownView`）在重负载并行单测下完成渲染。 */
async function waitForUi(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
  }
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
  if (setter) {
    setter.call(textarea, value);
  } else {
    textarea.value = value;
  }
  textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
}

function pressKey(target: HTMLElement, key: string): void {
  const event = Object.assign(
    new window.Event('keydown', { bubbles: true, cancelable: true }),
    { key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false },
  );
  target.dispatchEvent(event);
}

describe('VFS App terminal drawer integration', () => {
  let root: Root;
  let replaceStateSpy: ReturnType<typeof vi.fn>;
  let currentHash = '';
  let currentSearch = '';
  let sentRequests: ShellTerminalRequest[];
  let terminalHandler: (req: ShellTerminalRequest) => Promise<ShellTerminalResponse> | ShellTerminalResponse;

  function setupDom(initialSearch: string, initialHash: string): void {
    currentSearch = initialSearch;
    currentHash = initialHash;
    const { window: domWindow } = parseHTML('<!DOCTYPE html><html><body><div id="root"></div></body></html>');
    Object.defineProperty(domWindow, 'innerHeight', { value: 900, configurable: true });
    Object.defineProperty(domWindow.document, 'oninput', { value: null, configurable: true });
    Object.defineProperty(domWindow.document, 'compatMode', { value: 'CSS1Compat', configurable: true });

    replaceStateSpy = vi.fn((_state: unknown, _title: string, url?: string | URL | null) => {
      if (typeof url === 'string') {
        const hashIdx = url.indexOf('#');
        const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
        const queryIdx = beforeHash.indexOf('?');
        currentSearch = queryIdx >= 0 ? beforeHash.slice(queryIdx) : '';
        if (hashIdx >= 0) {
          currentHash = url.slice(hashIdx);
        }
      }
    });

    const locationProxy = {
      pathname: '/vfs.html',
      get search() {
        return currentSearch;
      },
      set search(value: string) {
        currentSearch = value;
      },
      get hash() {
        return currentHash;
      },
      set hash(value: string) {
        currentHash = value.startsWith('#') ? value : `#${value}`;
      },
    };

    Object.defineProperty(domWindow, 'location', { value: locationProxy, configurable: true });
    Object.defineProperty(domWindow, 'history', {
      value: { replaceState: replaceStateSpy },
      configurable: true,
    });
    Object.defineProperty(domWindow, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
      configurable: true,
    });
    class MockIntersectionObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(domWindow, 'IntersectionObserver', {
      value: MockIntersectionObserver,
      configurable: true,
    });

    for (const key of [
      'window',
      'document',
      'location',
      'history',
      'HTMLElement',
      'HTMLInputElement',
      'HTMLTextAreaElement',
      'HTMLButtonElement',
      'Event',
      'KeyboardEvent',
      'MouseEvent',
      'MutationObserver',
      'IntersectionObserver',
      'Node',
      'Element',
    ]) {
      vi.stubGlobal(key, domWindow[key]);
    }
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('chrome', fakeBrowser);
  }

  beforeEach(async () => {
    fakeBrowser.reset();
    sentRequests = [];
    fileViewLifecycle.mounts = [];
    fileViewLifecycle.unmounts = [];
    pdfLoaderMock.mockReset();
    parseOfficeDocumentMock.mockReset();
    await vfs.rm(ROOT_A, { recursive: true, force: true });
    await vfs.rm(ROOT_B, { recursive: true, force: true });
    await virtualShellSettings.setValue({ enabled: true, strictReadOnly: false });

    terminalHandler = (req) => {
      const sid = req.action === 'cancel' ? SESSION_A : req.sessionId;
      const wsRoot = workspaceRootForSession(sid);
      if (req.action === 'state' || req.action === 'reset') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: wsRoot,
            cwd: wsRoot,
            relativeCwd: '',
            envKeys: [],
          },
        };
      }
      if (req.action === 'cancel') return { ok: true };
      return {
        ok: true,
        result: {
          exitCode: 0,
          stdout: '',
          stderr: '',
          durationMs: 4,
          cwd: wsRoot,
          relativeCwd: '',
          truncated: false,
        },
      };
    };

    vi.spyOn(fakeBrowser.runtime, 'sendMessage').mockImplementation(async (raw: unknown) => {
      if (raw && typeof raw === 'object' && (raw as { kind?: unknown }).kind === SHELL_TERMINAL_MSG_KIND) {
        const req = raw as ShellTerminalRequest;
        sentRequests.push(req);
        return terminalHandler(req);
      }
      return undefined;
    });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root.unmount());
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await vfs.rm(ROOT_A, { recursive: true, force: true });
    await vfs.rm(ROOT_B, { recursive: true, force: true });
  });

  it('consumes launch params once, strips query string, avoids replaying prefill after close/reopen, and silently refreshes DirView on mutation', async () => {
    await vfs.mkdir(`${ROOT_A}/reports`, { recursive: true });
    await vfs.writeFile(`${ROOT_A}/reports/initial.txt`, 'v1');

    setupDom('?terminal=1&cmd=echo%20fresh%20%3E%20created.txt&cwd=reports', `#${encodeURIComponent(`${ROOT_A}/reports`)}`);

    terminalHandler = async (req) => {
      if (req.action === 'state') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: ROOT_A,
            cwd: ROOT_A,
            relativeCwd: '',
            envKeys: [],
          },
        };
      }
      if (req.action === 'exec') {
        const createdPath = `${ROOT_A}/reports/created.txt`;
        await vfs.writeFile(createdPath, 'fresh\n');
        return {
          ok: true,
          result: {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 6,
            cwd: `${ROOT_A}/reports`,
            relativeCwd: 'reports',
            truncated: false,
            changedFiles: [{ path: createdPath, kind: 'created' }],
            mutated: true,
          },
        };
      }
      return { ok: true };
    };

    const { default: App } = await import('./App');
    const { createRoot } = await import('react-dom/client');
    root = createRoot(document.querySelector('#root')!);

    await act(async () => {
      root.render(createElement(App));
    });
    await flushUi();

    // 1. 启动参数消费一次并从 URL 清理查询串；预填命令但不自动执行
    expect(replaceStateSpy).toHaveBeenCalledWith(null, '', `/vfs.html#${encodeURIComponent(`${ROOT_A}/reports`)}`);
    expect(currentSearch).toBe('');
    const drawer = document.querySelector('[data-testid="vfs-terminal-drawer"]');
    expect(drawer).not.toBeNull();
    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;
    expect(input.value).toBe('echo fresh > created.txt');
    expect(document.querySelector('[data-testid="vfs-terminal-cwd"]')?.textContent).toBe('reports');
    expect(sentRequests.filter((r) => r.action === 'exec')).toHaveLength(0);
    expect(document.querySelector('main')?.textContent).toContain('initial.txt');
    expect(document.querySelector('main')?.textContent).not.toContain('created.txt');

    // 2. 执行写命令后，DirView 静默刷新并展示新建的 created.txt
    await act(async () => {
      pressKey(input, 'Enter');
    });
    await flushUi();
    expect(document.querySelector('main')?.textContent).toContain('created.txt');

    // 3. 关闭抽屉后通过工具栏按钮重新打开：不回填过期的启动命令，cwd 取文件管理器当前目录
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="vfs-terminal-close"]')!.click();
    });
    expect(document.querySelector('[data-testid="vfs-terminal-drawer"]')).toBeNull();

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="vfs-toolbar-terminal-toggle"]')!.click();
    });
    await flushUi();

    const reopenedInput = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;
    expect(reopenedInput.value).toBe('');
    expect(document.querySelector('[data-testid="vfs-terminal-cwd"]')?.textContent).toBe('reports');
  });

  it('silently refreshes FileView (and revokes old blob URL after commit), resets drawer on session switch, and keeps the terminal available outside workspaces', async () => {
    const notePath = `${ROOT_A}/note.txt`;
    const imgPath = `${ROOT_A}/pixel.png`;
    await vfs.writeFile(notePath, 'before-edit');
    await vfs.writeFile(imgPath, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
    await vfs.mkdir(ROOT_B, { recursive: true });

    let blobCounter = 0;
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: () => {
        const url = `blob:test-${++blobCounter}`;
        createdUrls.push(url);
        return url;
      },
      revokeObjectURL: (url: string) => {
        revokedUrls.push(url);
      },
    });
    vi.stubGlobal('Image', class MockImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 1;
      naturalHeight = 1;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    });

    setupDom('', `#${encodeURIComponent(notePath)}`);

    terminalHandler = async (req) => {
      const sid = req.action === 'cancel' ? SESSION_A : req.sessionId;
      const wsRoot = workspaceRootForSession(sid);
      if (req.action === 'state') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: wsRoot,
            cwd: wsRoot,
            relativeCwd: '',
            envKeys: [],
          },
        };
      }
      if (req.action === 'exec') {
        if (req.command === 'update-note') {
          await vfs.writeFile(notePath, 'after-edit');
          return {
            ok: true,
            result: {
              exitCode: 0,
              stdout: 'updated\n',
              stderr: '',
              durationMs: 3,
              cwd: ROOT_A,
              relativeCwd: '',
              truncated: false,
              changedFiles: [{ path: notePath, kind: 'modified' }],
              mutated: true,
            },
          };
        }
        if (req.command === 'delete-note') {
          await vfs.rm(notePath, { force: true });
          return {
            ok: true,
            result: {
              exitCode: 0,
              stdout: '',
              stderr: '',
              durationMs: 3,
              cwd: ROOT_A,
              relativeCwd: '',
              truncated: false,
              changedFiles: [{ path: notePath, kind: 'deleted' }],
              mutated: true,
            },
          };
        }
        if (req.command === 'touch-img') {
          await vfs.writeFile(imgPath, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]));
          return {
            ok: true,
            result: {
              exitCode: 0,
              stdout: '',
              stderr: '',
              durationMs: 3,
              cwd: ROOT_A,
              relativeCwd: '',
              truncated: false,
              changedFiles: [{ path: imgPath, kind: 'modified' }],
              mutated: true,
            },
          };
        }
      }
      return { ok: true };
    };

    const { default: App } = await import('./App');
    const { createRoot } = await import('react-dom/client');
    root = createRoot(document.querySelector('#root')!);

    await act(async () => {
      root.render(createElement(App));
    });
    await flushUi();

    expect(document.querySelector('main')?.textContent).toContain('before-edit');

    // 打开终端并原地改写正在预览的文件
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="vfs-toolbar-terminal-toggle"]')!.click();
    });
    await flushUi();

    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;
    await act(async () => { setTextareaValue(input, 'update-note'); });
    await act(async () => { pressKey(input, 'Enter'); });
    await flushUi();
    expect(document.querySelector('main')?.textContent).toContain('after-edit');
    expect(document.querySelectorAll('[data-testid="vfs-terminal-entry"]')).toHaveLength(1);

    // 删除当前正在查看的文件后，静默切换为 pathNotFound 错误视图而不破坏终端抽屉
    await act(async () => { setTextareaValue(input, 'delete-note'); });
    await act(async () => { pressKey(input, 'Enter'); });
    await flushUi();
    expect(document.querySelector('main')?.textContent).toContain(`vfs.pathNotFound(${notePath})`);
    expect(document.querySelector('[data-testid="vfs-terminal-drawer"]')).not.toBeNull();

    // 切到图片文件并经终端触发静默刷新，验证旧 blob URL 在新视图 commit 后被干净释放
    window.location.hash = `#${encodeURIComponent(imgPath)}`;
    await act(async () => {
      window.dispatchEvent(new window.Event('hashchange'));
    });
    await flushUi();
    expect(createdUrls).toEqual(['blob:test-1']);
    expect(revokedUrls).toEqual([]);

    const imgInput = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;
    await act(async () => { setTextareaValue(imgInput, 'touch-img'); });
    await act(async () => { pressKey(imgInput, 'Enter'); });
    await flushUi();
    expect(createdUrls).toEqual(['blob:test-1', 'blob:test-2']);
    expect(revokedUrls).toEqual(['blob:test-1']);

    // 切到另一个会话工作区 → TerminalDrawer 因 key={activeSessionId} 重置历史条目
    window.location.hash = `#${encodeURIComponent(ROOT_B)}`;
    await act(async () => {
      window.dispatchEvent(new window.Event('hashchange'));
    });
    await flushUi();
    expect(document.querySelector('[data-testid="vfs-terminal-drawer"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="vfs-terminal-entry"]')).toHaveLength(0);

    // 离开会话工作区（导航到 `/`）→ 切换为独立终端：抽屉保留但重置历史，工具栏开关仍可见
    window.location.hash = '#/';
    await act(async () => {
      window.dispatchEvent(new window.Event('hashchange'));
    });
    await flushUi();
    expect(document.querySelector('[data-testid="vfs-terminal-drawer"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="vfs-terminal-entry"]')).toHaveLength(0);
    expect(document.querySelector('[data-testid="vfs-toolbar-terminal-toggle"]')).not.toBeNull();
  });

  it('shows the terminal toggle at the VFS root and opens the global terminal with cwd prefilled to /', async () => {
    setupDom('', '#/');

    const { default: App } = await import('./App');
    const { createRoot } = await import('react-dom/client');
    root = createRoot(document.querySelector('#root')!);

    await act(async () => {
      root.render(createElement(App));
    });
    await flushUi();

    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="vfs-toolbar-terminal-toggle"]');
    expect(toggle).not.toBeNull();
    expect(document.querySelector('[data-testid="vfs-terminal-drawer"]')).toBeNull();

    await act(async () => { toggle!.click(); });
    await flushUi();

    expect(document.querySelector('[data-testid="vfs-terminal-drawer"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="vfs-terminal-cwd"]')?.textContent).toBe('/');
    // 非对话目录使用独立终端会话
    expect(sentRequests.some((r) => r.action !== 'cancel' && r.sessionId === GLOBAL_TERMINAL_SESSION_ID)).toBe(true);
  });

  it('remounts FileView on silent refresh for pdf and spreadsheet while keeping text and markdown mounted', async () => {
    const pdfPath = `${ROOT_A}/report.pdf`;
    const xlsxPath = `${ROOT_A}/book.xlsx`;
    const txtPath = `${ROOT_A}/notes.txt`;
    const mdPath = `${ROOT_A}/readme.md`;
    await vfs.writeFile(pdfPath, new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]));
    await vfs.writeFile(xlsxPath, new Uint8Array([80, 75, 3, 4]));
    await vfs.writeFile(txtPath, 'text-v1');
    await vfs.writeFile(mdPath, '# Title v1\n');

    const pdfDestroySpies: Array<ReturnType<typeof vi.fn>> = [];
    let pdfVersion = 0;
    pdfLoaderMock.mockResolvedValue({
      getDocument: () => {
        const version = ++pdfVersion;
        const destroy = vi.fn(async () => {});
        pdfDestroySpies.push(destroy);
        const loadingTask: { destroy: typeof destroy; promise: Promise<unknown> } = {
          destroy,
          promise: Promise.resolve(null),
        };
        const fakeDoc = {
          numPages: version === 1 ? 3 : 1,
          loadingTask,
          getPage: async () => ({
            getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
            render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
          }),
        };
        loadingTask.promise = Promise.resolve(fakeDoc);
        return loadingTask;
      },
    });

    let xlsxVersion = 0;
    parseOfficeDocumentMock.mockImplementation(async () => {
      xlsxVersion += 1;
      if (xlsxVersion === 1) {
        return [
          { name: 'Sheet1', columns: ['A'], firstRow: 1, rows: [['v1-s1']], truncated: false },
          { name: 'Sheet2', columns: ['A'], firstRow: 1, rows: [['v1-s2']], truncated: false },
        ];
      }
      return [
        { name: 'Refreshed', columns: ['A'], firstRow: 1, rows: [['v2-only']], truncated: false },
      ];
    });

    setupDom('', `#${encodeURIComponent(pdfPath)}`);

    terminalHandler = async (req) => {
      if (req.action === 'state') {
        return {
          ok: true,
          state: {
            enabled: true,
            strictReadOnly: false,
            workspaceRoot: ROOT_A,
            cwd: ROOT_A,
            relativeCwd: '',
            envKeys: [],
          },
        };
      }
      if (req.action === 'exec') {
        if (req.command === 'refresh-pdf') {
          await vfs.writeFile(pdfPath, new Uint8Array([37, 80, 68, 70, 45, 49, 46, 53]));
        } else if (req.command === 'refresh-xlsx') {
          await vfs.writeFile(xlsxPath, new Uint8Array([80, 75, 3, 4, 1]));
        } else if (req.command === 'refresh-txt') {
          await vfs.writeFile(txtPath, 'text-v2');
        } else if (req.command === 'refresh-md') {
          await vfs.writeFile(mdPath, '# Title v2\n');
        }
        return {
          ok: true,
          result: {
            exitCode: 0,
            stdout: '',
            stderr: '',
            durationMs: 2,
            cwd: ROOT_A,
            relativeCwd: '',
            truncated: false,
            mutated: true,
          },
        };
      }
      return { ok: true };
    };

    const { default: App } = await import('./App');
    const { createRoot } = await import('react-dom/client');
    root = createRoot(document.querySelector('#root')!);

    await act(async () => {
      root.render(createElement(App));
    });
    await flushUi();

    // 打开终端抽屉用于驱动静默刷新
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="vfs-toolbar-terminal-toggle"]')!.click();
    });
    await flushUi();

    async function runCmd(cmd: string): Promise<void> {
      const input = document.querySelector<HTMLTextAreaElement>('[data-testid="vfs-terminal-input"]')!;
      await act(async () => { setTextareaValue(input, cmd); });
      await act(async () => { pressKey(input, 'Enter'); });
      await flushUi();
    }

    // 1. PDF 静默刷新必须卸载旧 FileView 并重新挂载新实例，同时在 commit 后释放旧 PDF 句柄
    expect(fileViewLifecycle.mounts.filter((m) => m.type === 'pdf')).toHaveLength(1);
    expect(fileViewLifecycle.unmounts.filter((m) => m.type === 'pdf')).toHaveLength(0);
    await runCmd('refresh-pdf');
    expect(fileViewLifecycle.mounts.filter((m) => m.type === 'pdf')).toHaveLength(2);
    expect(fileViewLifecycle.unmounts.filter((m) => m.type === 'pdf')).toHaveLength(1);
    expect(pdfDestroySpies[0]).toHaveBeenCalledTimes(1);
    expect(pdfDestroySpies[1]).not.toHaveBeenCalled();

    // 2. Spreadsheet 静默刷新必须重新挂载 FileView，使 WorkbookView 重置已选 sheet 索引不越界
    window.location.hash = `#${encodeURIComponent(xlsxPath)}`;
    await act(async () => { window.dispatchEvent(new window.Event('hashchange')); });
    await flushUi();
    expect(fileViewLifecycle.mounts.filter((m) => m.type === 'spreadsheet')).toHaveLength(1);
    // 先切到第 2 个 sheet（selected=1），随后静默刷新为仅 1 个 sheet
    const sheetButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('main section button'));
    const sheet2Btn = sheetButtons.find((btn) => btn.textContent === 'Sheet2');
    expect(sheet2Btn).toBeDefined();
    await act(async () => { sheet2Btn!.click(); });
    expect(document.querySelector('main')?.textContent).toContain('v1-s2');

    await runCmd('refresh-xlsx');
    expect(fileViewLifecycle.mounts.filter((m) => m.type === 'spreadsheet')).toHaveLength(2);
    expect(fileViewLifecycle.unmounts.filter((m) => m.type === 'spreadsheet')).toHaveLength(1);
    expect(document.querySelector('main')?.textContent).toContain('v2-only');

    // 3. Text 静默刷新原地更新内容，FileView 保持挂载不卸载
    window.location.hash = `#${encodeURIComponent(txtPath)}`;
    await act(async () => { window.dispatchEvent(new window.Event('hashchange')); });
    await flushUi();
    expect(fileViewLifecycle.mounts.filter((m) => m.type === 'text')).toHaveLength(1);
    expect(fileViewLifecycle.unmounts.filter((m) => m.type === 'text')).toHaveLength(0);
    expect(document.querySelector('main')?.textContent).toContain('text-v1');

    await runCmd('refresh-txt');
    expect(document.querySelector('main')?.textContent).toContain('text-v2');
    expect(fileViewLifecycle.mounts.filter((m) => m.type === 'text')).toHaveLength(1);
    expect(fileViewLifecycle.unmounts.filter((m) => m.type === 'text')).toHaveLength(0);

    // 4. Markdown 静默刷新原地更新内容，FileView 保持挂载不卸载
    window.location.hash = `#${encodeURIComponent(mdPath)}`;
    await act(async () => { window.dispatchEvent(new window.Event('hashchange')); });
    // MarkdownView 通过 React.lazy 动态导入，并行跑满 236 个测试文件时首次加载可能超过 60ms
    await waitForUi(() => Boolean(document.querySelector('main')?.textContent?.includes('Title v1')));
    expect(fileViewLifecycle.mounts.filter((m) => m.type === 'markdown')).toHaveLength(1);
    expect(fileViewLifecycle.unmounts.filter((m) => m.type === 'markdown')).toHaveLength(0);
    expect(document.querySelector('main')?.textContent).toContain('Title v1');

    await runCmd('refresh-md');
    await waitForUi(() => Boolean(document.querySelector('main')?.textContent?.includes('Title v2')));
    expect(document.querySelector('main')?.textContent).toContain('Title v2');
    expect(fileViewLifecycle.mounts.filter((m) => m.type === 'markdown')).toHaveLength(1);
    expect(fileViewLifecycle.unmounts.filter((m) => m.type === 'markdown')).toHaveLength(0);
  });
});
