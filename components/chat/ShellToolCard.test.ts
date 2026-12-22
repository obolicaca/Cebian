import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { downloadFile } from '@/lib/browser/downloads';
import type { BroadcastMessage } from '@/lib/ipc/protocol';
import { vfs } from '@/lib/persistence/vfs';
import { readTerminalLaunchParams } from '@/lib/shell/terminal-protocol';
import type { RunShellDetails, ShellUndoResult } from '@/lib/shell/types';
import { fileOutputHash } from '@/lib/tools/file-output';
import { TOOL_RUN_SHELL } from '@/lib/tools/names';
import { copyText } from '@/lib/ui/clipboard';
import { ConversationMessages } from './ConversationMessages';
import {
  ShellToolCard,
  formatRelativeShellCwd,
  formatShellDuration,
  parseRunShellDetails,
} from './ShellToolCard';

vi.mock('@/lib/i18n', () => ({
  getDisplayLanguage: () => 'en',
  t: (key: string, subs?: string[]) => (subs?.length ? `${key}(${subs.join(',')})` : key),
}));

vi.mock('@/lib/ui/clipboard', () => ({
  copyText: vi.fn(),
  readCopiedChatReferences: vi.fn(),
}));

vi.mock('@/lib/browser/downloads', () => ({
  downloadFile: vi.fn(),
}));

const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

const SESSION_ID = 'aedb831e-1285-4030-bd82-8c9581b5107f';
const OTHER_SESSION_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ROOT = `/workspaces/${SESSION_ID}`;

function makeDetails(overrides: Partial<RunShellDetails> = {}): RunShellDetails {
  return {
    command: 'grep -n ERROR logs.txt | head -n 5',
    cwd: WORKSPACE_ROOT,
    exitCode: 0,
    stdout: '2:ERROR db timeout\n',
    stderr: '',
    durationMs: 24,
    truncated: false,
    ...overrides,
  };
}

beforeEach(() => {
  fakeBrowser.reset();
});

describe('parseRunShellDetails', () => {
  it('accepts valid RunShellDetails payloads with or without optional fields', () => {
    const minimal = makeDetails();
    expect(parseRunShellDetails(minimal)).toEqual(minimal);

    const full = makeDetails({
      exitCode: 1,
      stderr: 'warning: minor\n',
      truncated: true,
      spillPath: `${WORKSPACE_ROOT}/.shell-outputs/call-1.log`,
      outputFilePath: `${WORKSPACE_ROOT}/report.csv`,
      changedFiles: [
        { path: `${WORKSPACE_ROOT}/report.csv`, kind: 'created' },
        { path: `${WORKSPACE_ROOT}/logs.txt`, kind: 'modified' },
        { path: `${WORKSPACE_ROOT}/old.txt`, kind: 'deleted' },
      ],
      undoCheckpointId: 'cp-123',
    });
    expect(parseRunShellDetails(full)).toEqual(full);

    // 返回全新对象且仅保留已校验字段，剔除外部多余或损坏属性
    const polluted = {
      ...minimal,
      extraField: 'ignored',
      changedFiles: 'corrupted',
      undoCheckpointId: '   ',
    };
    const parsed = parseRunShellDetails(polluted);
    expect(parsed).toEqual(minimal);
    expect(parsed).not.toBe(polluted);
    expect('extraField' in parsed!).toBe(false);
    expect('changedFiles' in parsed!).toBe(false);
    expect('undoCheckpointId' in parsed!).toBe(false);

    // 混合损坏条目的 changedFiles 仅保留合法项
    const mixed = {
      ...minimal,
      changedFiles: [
        { path: `${WORKSPACE_ROOT}/ok.txt`, kind: 'created' },
        { path: 'relative/no-slash.txt', kind: 'created' },
        { path: `${WORKSPACE_ROOT}/bad-kind.txt`, kind: 'renamed' },
        null,
      ],
    };
    expect(parseRunShellDetails(mixed)?.changedFiles).toEqual([
      { path: `${WORKSPACE_ROOT}/ok.txt`, kind: 'created' },
    ]);
  });

  it('rejects null, empty objects, arrays, and malformed field types', () => {
    const base = makeDetails();
    const invalidCases: unknown[] = [
      null,
      undefined,
      'string',
      42,
      [],
      {},
      { ...base, command: 123 },
      { ...base, cwd: null },
      { ...base, exitCode: 1.5 },
      { ...base, exitCode: Number.NaN },
      { ...base, exitCode: '0' },
      { ...base, stdout: null },
      { ...base, stderr: undefined },
      { ...base, durationMs: -1 },
      { ...base, durationMs: Number.POSITIVE_INFINITY },
      { ...base, truncated: 'false' },
      { ...base, spillPath: 123 },
      { ...base, outputFilePath: null },
    ];
    for (const candidate of invalidCases) {
      expect(parseRunShellDetails(candidate), JSON.stringify(candidate)).toBeUndefined();
    }
  });
});

describe('formatShellDuration', () => {
  it('formats sub-second, single-digit second, and multi-second durations cleanly', () => {
    expect(formatShellDuration(0)).toBe('0ms');
    expect(formatShellDuration(24)).toBe('24ms');
    expect(formatShellDuration(999)).toBe('999ms');
    expect(formatShellDuration(999.6)).toBe('1s');
    expect(formatShellDuration(1000)).toBe('1s');
    expect(formatShellDuration(1240)).toBe('1.2s');
    expect(formatShellDuration(9990)).toBe('10s');
    expect(formatShellDuration(15_400)).toBe('15s');
  });

  it('returns undefined for missing, negative, or non-finite values', () => {
    expect(formatShellDuration(undefined)).toBeUndefined();
    expect(formatShellDuration(-5)).toBeUndefined();
    expect(formatShellDuration(Number.NaN)).toBeUndefined();
    expect(formatShellDuration(Number.POSITIVE_INFINITY)).toBeUndefined();
  });
});

describe('formatRelativeShellCwd', () => {
  it('returns undefined for workspace root and compact relative paths for subdirectories', () => {
    expect(formatRelativeShellCwd(undefined, SESSION_ID)).toBeUndefined();
    expect(formatRelativeShellCwd('', SESSION_ID)).toBeUndefined();
    expect(formatRelativeShellCwd('.', SESSION_ID)).toBeUndefined();
    expect(formatRelativeShellCwd('./', SESSION_ID)).toBeUndefined();
    expect(formatRelativeShellCwd(WORKSPACE_ROOT, SESSION_ID)).toBeUndefined();
    expect(formatRelativeShellCwd(`${WORKSPACE_ROOT}/`, SESSION_ID)).toBeUndefined();

    expect(formatRelativeShellCwd(`${WORKSPACE_ROOT}/reports/q1`, SESSION_ID)).toBe('reports/q1');
    expect(formatRelativeShellCwd(`${WORKSPACE_ROOT}/reports/`, SESSION_ID)).toBe('reports');
    expect(formatRelativeShellCwd('./reports/q1/', SESSION_ID)).toBe('reports/q1');
    expect(formatRelativeShellCwd('sub/dir', SESSION_ID)).toBe('sub/dir');

    // 未提供 sessionId 时也能剥离标准 UUID 工作区前缀，但绝不误伤非 UUID 路径或裸 /workspaces
    expect(formatRelativeShellCwd(WORKSPACE_ROOT, null)).toBeUndefined();
    expect(formatRelativeShellCwd(`${WORKSPACE_ROOT}/nested`, null)).toBe('nested');
    expect(formatRelativeShellCwd(`/workspaces/${SESSION_ID.toUpperCase()}/nested/deep`, null)).toBe('nested/deep');
    expect(formatRelativeShellCwd('/workspaces', null)).toBe('/workspaces');
    expect(formatRelativeShellCwd('/workspaces/not-a-uuid/nested', null)).toBe('/workspaces/not-a-uuid/nested');
  });

  it('preserves cross-session paths and filesystem root "/" instead of spoofing or hiding them', () => {
    expect(formatRelativeShellCwd(`/workspaces/${OTHER_SESSION_ID}/secrets`, SESSION_ID))
      .toBe(`/workspaces/${OTHER_SESSION_ID}/secrets`);
    expect(formatRelativeShellCwd(`/workspaces/${OTHER_SESSION_ID}`, SESSION_ID))
      .toBe(`/workspaces/${OTHER_SESSION_ID}`);
    expect(formatRelativeShellCwd('/', SESSION_ID)).toBe('/');
    expect(formatRelativeShellCwd('/', null)).toBe('/');
    expect(formatRelativeShellCwd('/home/user/.cebian/memories', SESSION_ID))
      .toBe('/home/user/.cebian/memories');
    expect(formatRelativeShellCwd(`../${OTHER_SESSION_ID}`, SESSION_ID))
      .toBe(`../${OTHER_SESSION_ID}`);
  });
});

describe('ShellToolCard rendering', () => {
  it('renders collapsed header with $ prompt, ltr single-line command, duration, and non-zero exit badge', () => {
    const details = makeDetails({
      command: 'grep MISSING logs.txt\n| wc -l',
      exitCode: 1,
      durationMs: 1240,
    });
    const html = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'done',
        args: { command: details.command },
        details,
        sessionId: SESSION_ID,
      }),
    );

    expect(html).toContain('data-testid="shell-tool-card"');
    expect(html).toContain('data-status="done"');
    expect(html).toContain('data-exit-code="1"');
    expect(html).toContain('dir="ltr"');
    expect(html).toContain('>$<');
    expect(html).toContain('grep MISSING logs.txt | wc -l');
    expect(html).toContain('data-testid="shell-card-exit-code"');
    expect(html).toContain('chat.shell.exitCode(1)');
    expect(html).toContain('data-testid="shell-card-duration"');
    expect(html).toContain('1.2s');
    // 折叠态不渲染 stdout/stderr
    expect(html).not.toContain('data-testid="shell-card-stdout"');
  });

  it('omits exit code badge when exitCode is 0 or command is still running', () => {
    const okHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'echo ok' },
        details: makeDetails({ command: 'echo ok', exitCode: 0 }),
        sessionId: SESSION_ID,
      }),
    );
    expect(okHtml).not.toContain('data-testid="shell-card-exit-code"');

    const runningHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'running',
        args: { command: 'sleep 1' },
        sessionId: SESSION_ID,
      }),
    );
    expect(runningHtml).toContain('data-status="running"');
    expect(runningHtml).not.toContain('data-testid="shell-card-exit-code"');
    expect(runningHtml).not.toContain('data-testid="shell-card-duration"');
  });

  it('keeps artifact and spill rows hidden while collapsed, and renders deduplicated rows when expanded', () => {
    const artifactPath = `${WORKSPACE_ROOT}/reports/summary.csv`;
    const spillPath = `${WORKSPACE_ROOT}/.shell-outputs/call-1.log`;
    const collapsedHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'cat big.csv > reports/summary.csv' },
        details: makeDetails({ truncated: true, outputFilePath: artifactPath, spillPath }),
        outputFilePath: artifactPath,
        spillPath,
        sessionId: SESSION_ID,
      }),
    );
    expect(collapsedHtml).not.toContain('data-testid="shell-card-artifact"');
    expect(collapsedHtml).not.toContain('data-testid="shell-card-spill"');

    const html = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'cat big.csv > reports/summary.csv' },
        details: makeDetails({ truncated: true, outputFilePath: artifactPath, spillPath }),
        outputFilePath: artifactPath,
        spillPath,
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );

    expect(html).toContain('data-testid="shell-card-artifact"');
    expect(html).toContain('summary.csv');
    expect(html).toContain(`/vfs.html${fileOutputHash(artifactPath)}`);
    expect(html).toContain('data-testid="shell-card-spill"');
    expect(html).toContain('chat.shell.fullOutputLog');
    expect(html).toContain('call-1.log');
    expect(html).toContain(`/vfs.html${fileOutputHash(spillPath)}`);

    // 路径相同时不重复渲染第二条溢写行
    const dedupHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'echo hi' },
        details: makeDetails(),
        outputFilePath: artifactPath,
        spillPath: artifactPath,
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );
    expect(dedupHtml).toContain('data-testid="shell-card-artifact"');
    expect(dedupHtml).not.toContain('data-testid="shell-card-spill"');
  });

  it('renders expanded command, non-root cwd, stdout, stderr, copy buttons, and truncation notice', () => {
    const spillPath = `${WORKSPACE_ROOT}/.shell-outputs/call-2.log`;
    const html = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'rg ERROR .', cwd: 'logs' },
        details: makeDetails({
          command: 'rg ERROR .',
          cwd: `${WORKSPACE_ROOT}/logs`,
          exitCode: 2,
          stdout: 'app.log:12:ERROR fail\n',
          stderr: 'rg: skipped binary file\n',
          truncated: true,
          spillPath,
        }),
        spillPath,
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );

    expect(html).toContain('data-testid="shell-card-cwd"');
    expect(html).toContain('>logs<');
    expect(html).toContain('data-testid="shell-card-copy-command"');
    expect(html).toContain('data-testid="shell-card-stdout"');
    expect(html).toContain('app.log:12:ERROR fail');
    expect(html).toContain('data-testid="shell-card-copy-stdout"');
    expect(html).toContain('data-testid="shell-card-stderr"');
    expect(html).toContain('rg: skipped binary file');
    expect(html).toContain('data-testid="shell-card-copy-stderr"');
    expect(html).toContain('data-testid="shell-card-truncated"');
    expect(html).toContain('chat.shell.truncatedWithSpill');

    // 当溢写路径无有效文件名或与产物路径去重合并时，不渲染溢写行且回退为普通截断文案
    const trailingSlashSpillHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'rg ERROR .' },
        details: makeDetails({ truncated: true }),
        spillPath: `${WORKSPACE_ROOT}/.shell-outputs/`,
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );
    expect(trailingSlashSpillHtml).not.toContain('data-testid="shell-card-spill"');
    expect(trailingSlashSpillHtml).toContain('data-testid="shell-card-truncated"');
    expect(trailingSlashSpillHtml).toContain('chat.shell.truncated');
    expect(trailingSlashSpillHtml).not.toContain('chat.shell.truncatedWithSpill');

    const dedupTruncatedHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'rg ERROR .' },
        details: makeDetails({ truncated: true }),
        outputFilePath: spillPath,
        spillPath,
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );
    expect(dedupTruncatedHtml).not.toContain('data-testid="shell-card-spill"');
    expect(dedupTruncatedHtml).toContain('chat.shell.truncated');
    expect(dedupTruncatedHtml).not.toContain('chat.shell.truncatedWithSpill');
  });

  it('omits cwd badge at workspace root and renders no-output placeholder when stdout and stderr are empty', () => {
    const html = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'mkdir -p out' },
        details: makeDetails({ command: 'mkdir -p out', stdout: '', stderr: '' }),
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );

    expect(html).not.toContain('data-testid="shell-card-cwd"');
    expect(html).not.toContain('data-testid="shell-card-stdout"');
    expect(html).not.toContain('data-testid="shell-card-stderr"');
    expect(html).toContain('chat.shell.noOutput');
  });

  it('falls back gracefully when details are absent (error or historical messages)', () => {
    const errorHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'error',
        args: { command: 'rm -rf /home/user/.cebian' },
        result: 'Protected path is blocked by virtual shell security policy.',
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );

    expect(errorHtml).toContain('data-status="error"');
    expect(errorHtml).toContain('rm -rf /home/user/.cebian');
    expect(errorHtml).toContain('data-testid="shell-card-result"');
    expect(errorHtml).toContain('Protected path is blocked by virtual shell security policy.');
    expect(errorHtml).toContain('chat.shell.error');

    const emptyArgsHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'cancelled',
        args: {},
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );
    expect(emptyArgsHtml).toContain('data-status="cancelled"');
    expect(emptyArgsHtml).toContain('tools.runShell');
    expect(emptyArgsHtml).toContain('chat.tool.args');
    expect(emptyArgsHtml).toContain('aria-label="common.copy"');

    // 仅含空白的 command 视为缺失命令，回退展示原始参数而不是空白 Command 块
    const whitespaceCommandHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'error',
        args: { command: '   \n\t  ' },
        result: 'Shell command must be a non-empty string.',
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );
    expect(whitespaceCommandHtml).toContain('tools.runShell');
    expect(whitespaceCommandHtml).toContain('chat.tool.args');
    expect(whitespaceCommandHtml).toContain('Shell command must be a non-empty string.');

    // 错误态若同时存在 stderr 与不同的顶层错误 result，不隐藏错误说明
    const errorWithDetailsHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'error',
        args: { command: 'sleep 20' },
        details: makeDetails({ command: 'sleep 20', exitCode: 124, stderr: 'partial stderr' }),
        result: 'Shell command timed out after 15000ms.',
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );
    expect(errorWithDetailsHtml).toContain('partial stderr');
    expect(errorWithDetailsHtml).toContain('Shell command timed out after 15000ms.');
  });

  it('renders "Open in workspace terminal" link with encoded command and confined workspace hash when expanded', () => {
    const extractTerminalHref = (html: string): string | null => {
      const { document: doc } = parseHTML(html);
      const anchor = doc.querySelector('[data-testid="shell-card-open-terminal"]');
      return anchor ? anchor.getAttribute('href') : null;
    };

    const specialCmd = `jq '.rows[] | select(.q == "a&b#c=1+2%")' "my report.json" | head -n 5`;
    const expandedRootHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'done',
        args: { command: specialCmd },
        details: makeDetails({ command: specialCmd, cwd: WORKSPACE_ROOT }),
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );

    const rootHref = extractTerminalHref(expandedRootHtml);
    expect(rootHref).toBeTruthy();
    expect(expandedRootHtml).toContain('chat.shell.openInTerminal');

    const parsedRoot = new URL(rootHref!);
    expect(parsedRoot.pathname).toBe('/vfs.html');
    expect(parsedRoot.hash).toBe(`#${WORKSPACE_ROOT}`);
    expect(readTerminalLaunchParams(parsedRoot.search)).toEqual({
      openTerminal: true,
      command: specialCmd,
    });

    // 子目录 cwd 时保留工作区子目录路径
    const expandedSubHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'rg ERROR .', cwd: 'reports/q1' },
        details: makeDetails({ command: 'rg ERROR .', cwd: `${WORKSPACE_ROOT}/reports/q1` }),
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );
    const subHref = extractTerminalHref(expandedSubHtml);
    expect(subHref).toBeTruthy();
    const parsedSub = new URL(subHref!);
    expect(parsedSub.hash).toBe(`#${WORKSPACE_ROOT}/reports/q1`);
    expect(readTerminalLaunchParams(parsedSub.search)).toEqual({
      openTerminal: true,
      command: 'rg ERROR .',
      cwd: 'reports/q1',
    });

    // 越界 cwd（其他会话或 .. 逃逸）被强钳制回当前会话工作区根目录
    const escapingCwdHtml = renderToStaticMarkup(
      createElement(ShellToolCard, {
        status: 'error',
        args: { command: 'ls', cwd: `/workspaces/${OTHER_SESSION_ID}/secrets` },
        result: 'Blocked',
        sessionId: SESSION_ID,
        defaultOpen: true,
      }),
    );
    const escHref = extractTerminalHref(escapingCwdHtml);
    expect(escHref).toBeTruthy();
    const parsedEsc = new URL(escHref!);
    expect(parsedEsc.hash).toBe(`#${WORKSPACE_ROOT}`);
    expect(readTerminalLaunchParams(parsedEsc.search)).toEqual({
      openTerminal: true,
      command: 'ls',
    });

    // 折叠态、快照视图（archivedFilePaths）、缺失或非法 sessionId、空命令时均隐藏该入口
    const hiddenCases = [
      renderToStaticMarkup(createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'ls' },
        details: makeDetails({ command: 'ls' }),
        sessionId: SESSION_ID,
        defaultOpen: false,
      })),
      renderToStaticMarkup(createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'ls' },
        details: makeDetails({ command: 'ls' }),
        sessionId: SESSION_ID,
        archivedFilePaths: {},
        defaultOpen: true,
      })),
      renderToStaticMarkup(createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'ls' },
        details: makeDetails({ command: 'ls' }),
        sessionId: null,
        defaultOpen: true,
      })),
      renderToStaticMarkup(createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'ls' },
        details: makeDetails({ command: 'ls' }),
        sessionId: 'not-a-uuid',
        defaultOpen: true,
      })),
      renderToStaticMarkup(createElement(ShellToolCard, {
        status: 'error',
        args: { command: '   ' },
        sessionId: SESSION_ID,
        defaultOpen: true,
      })),
    ];
    for (const html of hiddenCases) {
      expect(html).not.toContain('data-testid="shell-card-open-terminal"');
    }
  });
});

describe('ShellToolCard interactive DOM behavior', () => {
  let root: Root;

  beforeEach(() => {
    const { window } = parseHTML('<html><body><main></main></body></html>');
    for (const key of ['window', 'document', 'HTMLElement', 'HTMLButtonElement', 'Event', 'MutationObserver', 'Node', 'Element']) {
      vi.stubGlobal(key, window[key]);
    }
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(document.querySelector('main')!);
    vi.mocked(copyText).mockReset();
    vi.mocked(downloadFile).mockReset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('toggles expand/collapse, copies command/stdout/stderr silently, and shows error toast on copy failure', async () => {
    const toastSuccess = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const details = makeDetails({
      command: 'grep ERROR app.log',
      stdout: 'line 1: ERROR boom\n',
      stderr: 'warn: trailing\n',
      exitCode: 1,
    });

    await act(async () => {
      root.render(createElement(ShellToolCard, {
        status: 'done',
        args: { command: details.command },
        details,
        sessionId: SESSION_ID,
      }));
    });

    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="shell-card-toggle"]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-testid="shell-card-stdout"]')).toBeNull();

    // 点击展开
    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-controls')).toBeTruthy();
    expect(document.querySelector('[data-testid="shell-card-stdout"]')?.textContent).toBe(details.stdout);
    expect(document.querySelector('[data-testid="shell-card-stderr"]')?.textContent).toBe(details.stderr);

    // 点击复制命令：使用 silent: true（避免叠加成功 toast）且按钮切换为已复制态
    vi.mocked(copyText).mockResolvedValueOnce(true);
    const copyCmdBtn = document.querySelector<HTMLButtonElement>('[data-testid="shell-card-copy-command"]')!;
    await act(async () => { copyCmdBtn.click(); });
    expect(copyText).toHaveBeenCalledWith(details.command, { silent: true });
    expect(copyCmdBtn.textContent).toContain('common.copied');
    expect(toastSuccess).not.toHaveBeenCalled();

    // 点击复制 stdout 与 stderr
    vi.mocked(copyText).mockResolvedValueOnce(true);
    const copyOutBtn = document.querySelector<HTMLButtonElement>('[data-testid="shell-card-copy-stdout"]')!;
    await act(async () => { copyOutBtn.click(); });
    expect(copyText).toHaveBeenCalledWith(details.stdout, { silent: true });

    // 复制失败时弹出错误 toast 且不切为已复制
    vi.mocked(copyText).mockResolvedValueOnce(false);
    const copyErrBtn = document.querySelector<HTMLButtonElement>('[data-testid="shell-card-copy-stderr"]')!;
    await act(async () => { copyErrBtn.click(); });
    expect(copyText).toHaveBeenCalledWith(details.stderr, { silent: true });
    expect(copyErrBtn.textContent).toContain('common.copy');
    expect(toastError).toHaveBeenCalledWith('common.copyFailed');

    // 再次点击折叠
    await act(async () => { toggle.click(); });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-testid="shell-card-stdout"]')).toBeNull();
  });

  it('tracks concurrent artifact and spill downloads independently and surfaces download errors', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const artifactPath = `${WORKSPACE_ROOT}/reports/summary.csv`;
    const spillPath = `${WORKSPACE_ROOT}/.shell-outputs/call-9.log`;

    let resolveArtifactRead!: (bytes: Uint8Array) => void;
    let resolveSpillRead!: (bytes: Uint8Array) => void;
    vi.spyOn(vfs, 'stat').mockResolvedValue({ isFile: () => true } as Awaited<ReturnType<typeof vfs.stat>>);
    vi.spyOn(vfs, 'readFile').mockImplementation((path: string) => {
      if (path === artifactPath) {
        return new Promise<Uint8Array>((resolve) => { resolveArtifactRead = resolve; });
      }
      if (path === spillPath) {
        return new Promise<Uint8Array>((resolve) => { resolveSpillRead = resolve; });
      }
      return Promise.reject(new Error(`Unexpected path: ${path}`));
    });
    const downloadedPayloads: Array<{ name: string; bytes: Uint8Array }> = [];
    vi.mocked(downloadFile).mockImplementation(async (name, content) => {
      const resolved = typeof content === 'function' ? await content() : content;
      const bytes = resolved instanceof Uint8Array
        ? resolved
        : resolved instanceof Blob
          ? new Uint8Array(await resolved.arrayBuffer())
          : new Uint8Array();
      downloadedPayloads.push({ name, bytes });
      return true;
    });

    await act(async () => {
      root.render(createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'cat big.csv > reports/summary.csv' },
        details: makeDetails({ truncated: true, outputFilePath: artifactPath, spillPath }),
        outputFilePath: artifactPath,
        spillPath,
        sessionId: SESSION_ID,
        defaultOpen: true,
      }));
    });

    const artifactLink = document.querySelector<HTMLAnchorElement>('[data-testid="shell-card-artifact"] a')!;
    const spillLink = document.querySelector<HTMLAnchorElement>('[data-testid="shell-card-spill"] a')!;
    const artifactBtn = document.querySelector<HTMLButtonElement>('[data-testid="shell-card-artifact-download"]')!;
    const spillBtn = document.querySelector<HTMLButtonElement>('[data-testid="shell-card-spill-download"]')!;

    // 下载按钮通过 aria-describedby 关联到对应的文件名链接，且两者 id 唯一不同
    expect(artifactLink.id).toBeTruthy();
    expect(spillLink.id).toBeTruthy();
    expect(artifactLink.id).not.toBe(spillLink.id);
    expect(artifactBtn.getAttribute('aria-describedby')).toBe(artifactLink.id);
    expect(spillBtn.getAttribute('aria-describedby')).toBe(spillLink.id);

    // 并发点击两个下载按钮：两者必须保持各自独立禁用，互不冲掉禁用态
    await act(async () => { artifactBtn.click(); });
    expect(artifactBtn.disabled).toBe(true);
    expect(spillBtn.disabled).toBe(false);

    await act(async () => { spillBtn.click(); });
    expect(artifactBtn.disabled).toBe(true);
    expect(spillBtn.disabled).toBe(true);

    // 先完成 spill 下载，artifact 仍应保持禁用
    await act(async () => {
      resolveSpillRead(new TextEncoder().encode('full spill log'));
    });
    expect(spillBtn.disabled).toBe(false);
    expect(artifactBtn.disabled).toBe(true);

    // 完成 artifact 下载后恢复可用
    await act(async () => {
      resolveArtifactRead(new TextEncoder().encode('col1,col2\n1,2\n'));
    });
    expect(artifactBtn.disabled).toBe(false);
    expect(downloadFile).toHaveBeenCalledTimes(2);
    expect(downloadFile).toHaveBeenCalledWith('call-9.log', expect.any(Function), 'application/octet-stream');
    expect(downloadFile).toHaveBeenCalledWith('summary.csv', expect.any(Function), 'application/octet-stream');
    expect(downloadedPayloads).toEqual([
      { name: 'call-9.log', bytes: new TextEncoder().encode('full spill log') },
      { name: 'summary.csv', bytes: new TextEncoder().encode('col1,col2\n1,2\n') },
    ]);
    expect(toastError).not.toHaveBeenCalled();

    // 下载失败（如文件已被删除）应弹出错误 toast 并恢复按钮
    vi.spyOn(vfs, 'stat').mockRejectedValueOnce(new Error('ENOENT'));
    await act(async () => { artifactBtn.click(); });
    expect(toastError).toHaveBeenCalledWith('common.downloadFailed');
    expect(artifactBtn.disabled).toBe(false);
  });

  it('renders changed-files summary badges, VFS links for created/modified, plain labels for deleted, and handles undo success', async () => {
    const toastSuccess = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const createdPath = `${WORKSPACE_ROOT}/reports/new.csv`;
    const modifiedPath = `${WORKSPACE_ROOT}/notes.md`;
    const deletedPath = `${WORKSPACE_ROOT}/obsolete.txt`;
    const details = makeDetails({
      command: 'echo a > reports/new.csv && echo b >> notes.md && rm obsolete.txt',
      changedFiles: [
        { path: createdPath, kind: 'created' },
        { path: modifiedPath, kind: 'modified' },
        { path: deletedPath, kind: 'deleted' },
      ],
      undoCheckpointId: 'cp-ok-1',
    });
    const onUndo = vi.fn<(checkpointId: string, force?: boolean) => Promise<ShellUndoResult>>()
      .mockResolvedValue({ ok: true, restored: details.changedFiles! });

    await act(async () => {
      root.render(createElement(ShellToolCard, {
        status: 'done',
        args: { command: details.command },
        details,
        sessionId: SESSION_ID,
        onUndo,
        defaultOpen: true,
      }));
    });

    // 新增与修改文件渲染可点击 VFS 链接，删除文件渲染无死链的普通标签（不再展示汇总计数徽章）
    expect(document.querySelector('[data-testid="shell-card-changes-created"]')).toBeNull();
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('[data-testid="shell-card-changed-file-link"]'));
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      expect.stringContaining(`/vfs.html${fileOutputHash(createdPath)}`),
      expect.stringContaining(`/vfs.html${fileOutputHash(modifiedPath)}`),
    ]);
    const labels = Array.from(document.querySelectorAll<HTMLSpanElement>('[data-testid="shell-card-changed-file-label"]'));
    expect(labels).toHaveLength(1);
    expect(labels[0].textContent).toContain('obsolete.txt');
    expect(labels[0].getAttribute('data-change-kind')).toBe('deleted');

    // 点击撤销 → 调用 onUndo(checkpointId, false) → 切换为已撤销徽章 + 成功 toast
    const undoBtn = document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!;
    await act(async () => { undoBtn.click(); });

    expect(onUndo).toHaveBeenCalledWith('cp-ok-1', false);
    expect(document.querySelector('[data-testid="shell-card-undo"]')).toBeNull();
    expect(document.querySelector('[data-testid="shell-card-undone"]')?.textContent)
      .toContain('chat.shell.undone');
    expect(toastSuccess).toHaveBeenCalledWith('chat.shell.undoSuccess');

    // 撤销成功后，原新建文件已被移除，不再保留指向已删文件的死链
    const postUndoLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('[data-testid="shell-card-changed-file-link"]'));
    expect(postUndoLinks.some((a) => a.getAttribute('data-change-kind') === 'created')).toBe(false);
  });

  it('shows all changed files when expanded and hides undo on archived cards', async () => {
    const manyChanges = Array.from({ length: 10 }, (_, idx) => ({
      path: `${WORKSPACE_ROOT}/file-${idx + 1}.txt`,
      kind: 'created' as const,
    }));
    await act(async () => {
      root.render(createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'touch file-{1..10}.txt' },
        details: makeDetails({ changedFiles: manyChanges, undoCheckpointId: 'cp-many' }),
        sessionId: SESSION_ID,
        onUndo: vi.fn(),
        defaultOpen: true,
      }));
    });

    // 展开后直接展示全部变更文件，不再二次折叠隐藏
    expect(document.querySelectorAll('[data-testid="shell-card-changed-file-link"]')).toHaveLength(10);

    // 归档/快照视图即使传入 onUndo 也隐藏撤销按钮，且未归档文件不生成死链
    await act(async () => {
      root.render(createElement(ShellToolCard, {
        status: 'done',
        args: { command: 'echo hi > file-1.txt' },
        details: makeDetails({ changedFiles: manyChanges.slice(0, 2), undoCheckpointId: 'cp-arch' }),
        sessionId: SESSION_ID,
        archivedFilePaths: { [`${WORKSPACE_ROOT}/file-1.txt`]: '/home/user/.cebian/favorites/fav-1/file-1.txt' },
        onUndo: vi.fn(),
        defaultOpen: true,
      }));
    });
    expect(document.querySelector('[data-testid="shell-card-undo"]')).toBeNull();
    expect(document.querySelectorAll('[data-testid="shell-card-changed-file-link"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-testid="shell-card-changed-file-label"]')).toHaveLength(1);
  });

  it('displays inline conflict notice with conflicting filenames, cancel reset, and force overwrite override', async () => {
    const toastSuccess = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const conflictFile = `${WORKSPACE_ROOT}/reports/data.csv`;
    const details = makeDetails({
      command: 'echo x > reports/data.csv',
      changedFiles: [{ path: conflictFile, kind: 'modified' }],
      undoCheckpointId: 'cp-conflict-1',
    });
    const onUndo = vi.fn<(checkpointId: string, force?: boolean) => Promise<ShellUndoResult>>()
      .mockResolvedValueOnce({ ok: false, reason: 'conflict', conflicts: [conflictFile] })
      .mockResolvedValueOnce({ ok: false, reason: 'conflict', conflicts: [conflictFile] })
      .mockResolvedValueOnce({ ok: true, restored: details.changedFiles! });

    await act(async () => {
      root.render(createElement(ShellToolCard, {
        status: 'done',
        args: { command: details.command },
        details,
        sessionId: SESSION_ID,
        onUndo,
        defaultOpen: true,
      }));
    });

    // 首次点击触发冲突提示并展示冲突文件名
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.click();
    });
    expect(onUndo).toHaveBeenNthCalledWith(1, 'cp-conflict-1', false);
    expect(document.querySelector('[data-testid="shell-card-undo-conflict"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="shell-card-undo-conflict-files"]')?.textContent)
      .toContain('reports/data.csv');
    expect(document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.disabled).toBe(true);

    // 点击取消关闭冲突提示并恢复撤销按钮
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo-cancel"]')!.click();
    });
    expect(document.querySelector('[data-testid="shell-card-undo-conflict"]')).toBeNull();
    expect(document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.disabled).toBe(false);

    // 再次点击后选择「仍要覆盖还原」调用 force: true
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo-force"]')!.click();
    });
    expect(onUndo).toHaveBeenNthCalledWith(3, 'cp-conflict-1', true);
    expect(document.querySelector('[data-testid="shell-card-undo-conflict"]')).toBeNull();
    expect(document.querySelector('[data-testid="shell-card-undone"]')).not.toBeNull();
    expect(toastSuccess).toHaveBeenCalledWith('chat.shell.undoSuccess');
  });

  it('handles expired, already_undone, busy, and error undo outcomes cleanly', async () => {
    const toastInfo = vi.spyOn(toast, 'info').mockImplementation(() => '');
    const toastWarning = vi.spyOn(toast, 'warning').mockImplementation(() => '');
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const details = makeDetails({
      command: 'echo x > a.txt',
      changedFiles: [{ path: `${WORKSPACE_ROOT}/a.txt`, kind: 'created' }],
      undoCheckpointId: 'cp-states',
    });

    // 1. busy 与 error 保持可重试状态
    const onUndo = vi.fn<(checkpointId: string, force?: boolean) => Promise<ShellUndoResult>>()
      .mockResolvedValueOnce({ ok: false, reason: 'busy' })
      .mockResolvedValueOnce({ ok: false, reason: 'error', error: 'disconnected' })
      .mockResolvedValueOnce({ ok: false, reason: 'not_found' });

    await act(async () => {
      root.render(createElement(ShellToolCard, {
        status: 'done',
        args: { command: details.command },
        details,
        sessionId: SESSION_ID,
        onUndo,
        defaultOpen: true,
      }));
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.click();
    });
    expect(toastWarning).toHaveBeenCalledWith('chat.shell.undoBusy');
    expect(document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')).not.toBeNull();

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.click();
    });
    expect(toastError).toHaveBeenCalledWith('chat.shell.undoFailed');
    expect(document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')).not.toBeNull();

    // 2. not_found 切为过期提示
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.click();
    });
    expect(toastInfo).toHaveBeenCalledWith('chat.shell.undoExpired');
    expect(document.querySelector('[data-testid="shell-card-undo-expired"]')?.textContent)
      .toContain('chat.shell.undoExpired');
    expect(document.querySelector('[data-testid="shell-card-undo"]')).toBeNull();

    // 3. already_undone（新 checkpointId 触发状态重置）切为已撤销徽章
    const onUndoAlready = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'already_undone' });
    await act(async () => {
      root.render(createElement(ShellToolCard, {
        status: 'done',
        args: { command: details.command },
        details: { ...details, undoCheckpointId: 'cp-already' },
        sessionId: SESSION_ID,
        onUndo: onUndoAlready,
        defaultOpen: true,
      }));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.click();
    });
    expect(toastInfo).toHaveBeenCalledWith('chat.shell.alreadyUndone');
    expect(document.querySelector('[data-testid="shell-card-undone"]')).not.toBeNull();

    // 4. cancelled（例如在途切换会话）静默复位，不误弹「快照已过期」或失败 toast
    toastInfo.mockClear();
    toastWarning.mockClear();
    toastError.mockClear();
    const onUndoCancelled = vi.fn().mockResolvedValueOnce({ ok: false, reason: 'cancelled' });
    await act(async () => {
      root.render(createElement(ShellToolCard, {
        status: 'done',
        args: { command: details.command },
        details: { ...details, undoCheckpointId: 'cp-cancelled' },
        sessionId: SESSION_ID,
        onUndo: onUndoCancelled,
        defaultOpen: true,
      }));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.click();
    });
    expect(toastInfo).not.toHaveBeenCalled();
    expect(toastWarning).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="shell-card-undo"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="shell-card-undo-expired"]')).toBeNull();
  });

  it('ignores late undo responses after undoCheckpointId changes mid-flight', async () => {
    const toastSuccess = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const first = Promise.withResolvers<ShellUndoResult>();
    const onUndo = vi.fn<(checkpointId: string, force?: boolean) => Promise<ShellUndoResult>>()
      .mockReturnValueOnce(first.promise);

    const baseDetails = makeDetails({
      command: 'echo x > a.txt',
      changedFiles: [{ path: `${WORKSPACE_ROOT}/a.txt`, kind: 'created' }],
      undoCheckpointId: 'cp-old',
    });

    await act(async () => {
      root.render(createElement(ShellToolCard, {
        status: 'done',
        args: { command: baseDetails.command },
        details: baseDetails,
        sessionId: SESSION_ID,
        onUndo,
        defaultOpen: true,
      }));
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.click();
    });
    expect(document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.disabled).toBe(true);

    // 未等 cp-old 返回就切换到 cp-new
    await act(async () => {
      root.render(createElement(ShellToolCard, {
        status: 'done',
        args: { command: baseDetails.command },
        details: { ...baseDetails, undoCheckpointId: 'cp-new' },
        sessionId: SESSION_ID,
        onUndo,
        defaultOpen: true,
      }));
    });
    expect(document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.disabled).toBe(false);

    // 迟到的 cp-old 响应绝不能把 cp-new 标记成已撤销，也不得弹成功 toast
    await act(async () => {
      first.resolve({ ok: true, restored: baseDetails.changedFiles! });
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="shell-card-undone"]')).toBeNull();
    expect(document.querySelector('[data-testid="shell-card-undo"]')).not.toBeNull();
    expect(toastSuccess).not.toHaveBeenCalled();

    // 即使 undoCheckpointId 相同，仅切换 sessionId 也必须重置撤销状态并忽略旧会话的迟到响应
    const second = Promise.withResolvers<ShellUndoResult>();
    onUndo.mockReturnValueOnce(second.promise);
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.click();
    });
    expect(document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.disabled).toBe(true);

    const OTHER_SESSION_ID = '22222222-2222-4222-8222-222222222222';
    await act(async () => {
      root.render(createElement(ShellToolCard, {
        status: 'done',
        args: { command: baseDetails.command },
        details: { ...baseDetails, undoCheckpointId: 'cp-new' },
        sessionId: OTHER_SESSION_ID,
        onUndo,
        defaultOpen: true,
      }));
    });
    expect(document.querySelector<HTMLButtonElement>('[data-testid="shell-card-undo"]')!.disabled).toBe(false);

    await act(async () => {
      second.resolve({ ok: true, restored: baseDetails.changedFiles! });
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="shell-card-undone"]')).toBeNull();
    expect(document.querySelector('[data-testid="shell-card-undo"]')).not.toBeNull();
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});

describe('ConversationMessages wiring for TOOL_RUN_SHELL', () => {
  it('renders ShellToolCard with parsed details, artifact link, spill link, and respects archivedFilePaths', async () => {
    const artifactPath = `${WORKSPACE_ROOT}/reports/out.csv`;
    const spillPath = `${WORKSPACE_ROOT}/.shell-outputs/tc-shell-1.log`;
    const details = makeDetails({
      command: 'grep ERROR big.log > reports/out.csv',
      exitCode: 1,
      durationMs: 42,
      truncated: true,
      outputFilePath: artifactPath,
      spillPath,
      changedFiles: [
        { path: artifactPath, kind: 'created' },
        { path: `${WORKSPACE_ROOT}/removed.txt`, kind: 'deleted' },
      ],
      undoCheckpointId: 'cp-conv-1',
    });
    const messages = [
      {
        role: 'assistant',
        entryId: 'a1',
        timestamp: 100,
        api: 'openai-completions',
        provider: 'openai',
        model: 'gpt-4o',
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'toolUse',
        content: [
          {
            type: 'toolCall',
            id: 'tc-shell-1',
            name: TOOL_RUN_SHELL,
            arguments: { command: details.command },
          },
        ],
      },
      {
        role: 'toolResult',
        entryId: 'tr1',
        toolCallId: 'tc-shell-1',
        toolName: TOOL_RUN_SHELL,
        isError: false,
        timestamp: 150,
        content: [{ type: 'text', text: 'Exit code: 1' }],
        details,
      },
    ] as unknown as readonly BroadcastMessage[];

    // 折叠态仅渲染单行命令栏，不平铺产物、日志或变更区
    const liveHtml = renderToStaticMarkup(
      createElement(ConversationMessages, {
        messages,
        sessionId: SESSION_ID,
        live: {
          pendingTools: new Map(),
          pendingPermissions: new Map(),
          resolveTool: vi.fn(),
          resolvePermission: vi.fn(),
          undoShellCheckpoint: vi.fn(),
          branchInfo: {},
          isAgentRunning: false,
          isCompacting: false,
          effectiveRunning: false,
          quoteMessage: vi.fn(),
          messageActions: () => ({}),
          handleEdit: vi.fn(),
          handleRetry: vi.fn(),
          handleFork: vi.fn(),
          handleSwitchBranch: vi.fn(),
        },
      }),
    );
    expect(liveHtml).toContain('data-testid="shell-tool-card"');
    expect(liveHtml).toContain('data-status="done"');
    expect(liveHtml).toContain('data-exit-code="1"');
    expect(liveHtml).toContain('42ms');
    expect(liveHtml).not.toContain('data-testid="shell-card-artifact"');
    expect(liveHtml).not.toContain('data-testid="shell-card-spill"');
    expect(liveHtml).not.toContain('data-testid="shell-card-changes"');

    // 交互展开后，实时视图展示产物、溢写日志、全部变更文件与撤销按钮；归档快照视图隐藏溢写与撤销并映射到归档副本
    const { window } = parseHTML('<html><body><main></main></body></html>');
    for (const key of ['window', 'document', 'HTMLElement', 'HTMLButtonElement', 'Event', 'MutationObserver', 'Node', 'Element']) {
      vi.stubGlobal(key, window[key]);
    }
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.querySelector('main')!;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(ConversationMessages, {
          messages,
          sessionId: SESSION_ID,
          live: {
            pendingTools: new Map(),
            pendingPermissions: new Map(),
            resolveTool: vi.fn(),
            resolvePermission: vi.fn(),
            undoShellCheckpoint: vi.fn(),
            branchInfo: {},
            isAgentRunning: false,
            isCompacting: false,
            effectiveRunning: false,
            quoteMessage: vi.fn(),
            messageActions: () => ({}),
            handleEdit: vi.fn(),
            handleRetry: vi.fn(),
            handleFork: vi.fn(),
            handleSwitchBranch: vi.fn(),
          },
        }));
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="shell-card-toggle"]')!.click();
      });
      expect(container.innerHTML).toContain('data-testid="shell-card-artifact"');
      expect(container.innerHTML).toContain(`/vfs.html${fileOutputHash(artifactPath)}`);
      expect(container.innerHTML).toContain('data-testid="shell-card-spill"');
      expect(container.innerHTML).toContain(`/vfs.html${fileOutputHash(spillPath)}`);
      expect(container.innerHTML).toContain('data-testid="shell-card-changes"');
      expect(container.innerHTML).toContain('data-testid="shell-card-undo"');

      const archivedCopy = `/home/user/.cebian/favorites/fav-1/out.csv`;
      await act(async () => {
        root.render(createElement(ConversationMessages, {
          messages,
          sessionId: SESSION_ID,
          archivedFilePaths: { [artifactPath]: archivedCopy },
        }));
      });
      expect(container.innerHTML).toContain('data-testid="shell-card-artifact"');
      expect(container.innerHTML).toContain(`/vfs.html${fileOutputHash(archivedCopy)}`);
      expect(container.innerHTML).not.toContain('data-testid="shell-card-spill"');
      expect(container.innerHTML).toContain('data-testid="shell-card-changes"');
      expect(container.innerHTML).not.toContain('data-testid="shell-card-undo"');
    } finally {
      await act(async () => { root.unmount(); });
      vi.unstubAllGlobals();
    }
  });
});
