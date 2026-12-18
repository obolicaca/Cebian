import { describe, expect, it } from 'vitest';
import { SHELL_COMMAND_GROUPS } from '@/lib/shell/command-reference';
import { CEBIAN_CUSTOM_SHELL_COMMANDS } from '@/lib/shell/custom-commands';
import { getAvailableShellCommands } from '@/lib/shell/engine';

describe('SHELL_COMMAND_GROUPS', () => {
  it('only lists headless built-in commands and Cebian custom commands, with full coverage of CEBIAN_CUSTOM_SHELL_COMMANDS', () => {
    const originalWindow = globalThis.window;
    const originalDocument = globalThis.document;
    try {
      Reflect.deleteProperty(globalThis, 'window');
      Reflect.deleteProperty(globalThis, 'document');

      const available = new Set<string>([
        ...getAvailableShellCommands(),
        ...CEBIAN_CUSTOM_SHELL_COMMANDS,
      ]);
      const seen = new Set<string>();

      expect(SHELL_COMMAND_GROUPS.length).toBeGreaterThan(0);

      for (const group of SHELL_COMMAND_GROUPS) {
        expect(group.commands.length).toBeGreaterThan(0);
        for (const cmd of group.commands) {
          expect(available.has(cmd), `Command "${cmd}" in group "${group.id}" is not available headlessly`).toBe(true);
          expect(seen.has(cmd), `Duplicate command "${cmd}" in SHELL_COMMAND_GROUPS`).toBe(false);
          seen.add(cmd);
        }
      }

      // 确保所有 Cebian 自定义管道命令均已纳入速查清单，防止新增命令遗漏文档与设置页展示
      for (const customCmd of CEBIAN_CUSTOM_SHELL_COMMANDS) {
        expect(seen.has(customCmd), `Custom command "${customCmd}" is missing from SHELL_COMMAND_GROUPS`).toBe(true);
      }

      // 显式防止浏览器不可用、仅 Node 可用或仅 DOM 可用命令混入设置页速查清单
      for (const forbidden of [
        'yq',
        'xan',
        'tar',
        'sqlite3',
        'python3',
        'node',
        'js-exec',
        'curl',
        'wget',
        'html-to-markdown',
      ]) {
        expect(seen.has(forbidden), `Forbidden command "${forbidden}" must not appear in SHELL_COMMAND_GROUPS`).toBe(false);
      }
    } finally {
      if (originalWindow !== undefined) {
        Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true, writable: true });
      }
      if (originalDocument !== undefined) {
        Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true, writable: true });
      }
    }
  });
});
