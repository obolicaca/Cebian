import { describe, expect, it } from 'vitest';
import {
  SHELL_TERMINAL_MSG_KIND,
  buildVfsTerminalUrl,
  isShellTerminalMessage,
  readTerminalLaunchParams,
} from '@/lib/shell/terminal-protocol';

const SESSION_ID = 'aedb831e-1285-4030-bd82-8c9581b5107f';
const OTHER_SESSION_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ROOT = `/workspaces/${SESSION_ID}`;

describe('isShellTerminalMessage', () => {
  it('accepts objects carrying SHELL_TERMINAL_MSG_KIND and rejects all other shapes', () => {
    expect(isShellTerminalMessage({ kind: SHELL_TERMINAL_MSG_KIND, action: 'state', sessionId: SESSION_ID })).toBe(true);
    expect(isShellTerminalMessage({ kind: SHELL_TERMINAL_MSG_KIND })).toBe(true);
    expect(isShellTerminalMessage({ kind: 'other' })).toBe(false);
    expect(isShellTerminalMessage(null)).toBe(false);
    expect(isShellTerminalMessage(undefined)).toBe(false);
    expect(isShellTerminalMessage('cebian:shell-terminal')).toBe(false);
    expect(isShellTerminalMessage([])).toBe(false);
  });
});

describe('readTerminalLaunchParams', () => {
  it('parses terminal=1 with optional cmd and cwd parameters', () => {
    expect(readTerminalLaunchParams('?terminal=1&cmd=grep%20-n%20ERROR%20app.log&cwd=reports%2Fq1')).toEqual({
      openTerminal: true,
      command: 'grep -n ERROR app.log',
      cwd: 'reports/q1',
    });
    expect(readTerminalLaunchParams('?terminal=true')).toEqual({ openTerminal: true });
    expect(readTerminalLaunchParams('terminal=1&cmd=ls+-la')).toEqual({
      openTerminal: true,
      command: 'ls -la',
    });
  });

  it('ignores inactive terminal flags, whitespace-only commands, and NUL-byte payloads', () => {
    expect(readTerminalLaunchParams('')).toEqual({ openTerminal: false });
    expect(readTerminalLaunchParams('?cmd=ls')).toEqual({ openTerminal: false });
    expect(readTerminalLaunchParams('?terminal=0&cmd=ls')).toEqual({ openTerminal: false });
    expect(readTerminalLaunchParams('?terminal=1&cmd=%20%20%0A&cwd=%20')).toEqual({ openTerminal: true });
    expect(readTerminalLaunchParams('?terminal=1&cmd=echo%00bad&cwd=sub%00dir')).toEqual({ openTerminal: true });
  });
});

describe('buildVfsTerminalUrl', () => {
  it('builds encoded VFS terminal URLs with workspace root or subdirectory cwd and round-trips safely', () => {
    const complexCmd = `jq '.items[] | select(.q == "a&b#c=1+2%")' "my file.json"\n| head -n 5`;
    const rootUrl = buildVfsTerminalUrl(WORKSPACE_ROOT, {
      baseUrl: 'chrome-extension://test-ext/vfs.html',
      command: complexCmd,
    });
    expect(rootUrl).toBeDefined();
    const parsedRoot = new URL(rootUrl!);
    expect(parsedRoot.pathname).toBe('/vfs.html');
    expect(parsedRoot.hash).toBe(`#${WORKSPACE_ROOT}`);
    expect(readTerminalLaunchParams(parsedRoot.search)).toEqual({
      openTerminal: true,
      command: complexCmd,
    });

    const subUrl = buildVfsTerminalUrl(WORKSPACE_ROOT, {
      baseUrl: 'chrome-extension://test-ext/vfs.html',
      command: 'rg ERROR .',
      cwd: `${WORKSPACE_ROOT}/reports/q1`,
    });
    expect(subUrl).toBeDefined();
    const parsedSub = new URL(subUrl!);
    expect(parsedSub.hash).toBe(`#${WORKSPACE_ROOT}/reports/q1`);
    expect(readTerminalLaunchParams(parsedSub.search)).toEqual({
      openTerminal: true,
      command: 'rg ERROR .',
      cwd: 'reports/q1',
    });

    // 支持直接传入工作区子目录作为 workspacePath
    const fromSubPath = buildVfsTerminalUrl(`${WORKSPACE_ROOT}/logs`, { command: 'ls' });
    expect(fromSubPath).toBe(`/vfs.html?terminal=1&cmd=ls&cwd=logs#${WORKSPACE_ROOT}/logs`);
  });

  it('confines escaping or cross-session cwd back to the session workspace root and rejects invalid workspace paths', () => {
    const crossSession = buildVfsTerminalUrl(WORKSPACE_ROOT, {
      baseUrl: 'chrome-extension://test-ext/vfs.html',
      command: 'ls',
      cwd: `/workspaces/${OTHER_SESSION_ID}/secrets`,
    });
    const parsedCross = new URL(crossSession!);
    expect(parsedCross.hash).toBe(`#${WORKSPACE_ROOT}`);
    expect(readTerminalLaunchParams(parsedCross.search)).toEqual({
      openTerminal: true,
      command: 'ls',
    });

    const dotDotEscape = buildVfsTerminalUrl(WORKSPACE_ROOT, {
      baseUrl: 'chrome-extension://test-ext/vfs.html',
      command: 'ls',
      cwd: '../../home/user/.cebian',
    });
    expect(new URL(dotDotEscape!).hash).toBe(`#${WORKSPACE_ROOT}`);
    expect(readTerminalLaunchParams(new URL(dotDotEscape!).search).cwd).toBeUndefined();

    // 非法工作区根路径直接返回 undefined
    expect(buildVfsTerminalUrl('/workspaces')).toBeUndefined();
    expect(buildVfsTerminalUrl('/workspaces/not-a-uuid')).toBeUndefined();
    expect(buildVfsTerminalUrl('/home/user/.cebian/memories')).toBeUndefined();
    expect(buildVfsTerminalUrl(`${WORKSPACE_ROOT}/../${OTHER_SESSION_ID}`)).toBeUndefined();
    expect(buildVfsTerminalUrl(`${WORKSPACE_ROOT}/\ud800`)).toBeUndefined();

    // 含孤立 UTF-16 代理对的损坏命令或 cwd 不得抛出 URIError
    const malformedCmdUrl = buildVfsTerminalUrl(WORKSPACE_ROOT, {
      baseUrl: 'chrome-extension://test-ext/vfs.html',
      command: 'echo \ud800',
      cwd: 'bad\ud800dir',
    });
    expect(malformedCmdUrl).toBe(`chrome-extension://test-ext/vfs.html?terminal=1#${WORKSPACE_ROOT}`);
  });
});
