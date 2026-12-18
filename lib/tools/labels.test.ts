import path from 'node:path';
import { parseMessagesFile } from '@wxt-dev/i18n/build';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { formatMessage, type Messages } from '@/lib/i18n/format';
import { getToolLabel } from '@/lib/tools/labels';
import { TOOL_RUN_SHELL } from '@/lib/tools/names';

const ROOT = path.resolve(import.meta.dirname, '../..');
let enMessages: Messages = {};

beforeAll(async () => {
  const parsed = await parseMessagesFile(path.join(ROOT, 'locales/en.yml'));
  const dict: Messages = {};
  for (const item of parsed) {
    if (item.type !== 'plural') {
      dict[item.key.join('_')] = { message: item.message };
    }
  }
  enMessages = dict;
});

beforeEach(() => {
  fakeBrowser.reset();
  vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation((key, substitutions) => {
    const subs = substitutions === undefined ? [] : Array.isArray(substitutions) ? substitutions : [substitutions];
    return formatMessage(enMessages, key, subs.length ? [subs] : []) ?? '';
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getToolLabel for TOOL_RUN_SHELL', () => {
  it('formats a concise single-line shell command label via i18n', () => {
    expect(getToolLabel(TOOL_RUN_SHELL, { command: 'grep -n ERROR logs.txt | head -n 5' }))
      .toBe('Running shell: grep -n ERROR logs.txt | head -n 5');
  });

  it('collapses multiline commands and truncates overly long commands', () => {
    const multiline = '  for f in *.log; do\n    grep ERROR "$f"\n  done  ';
    expect(getToolLabel(TOOL_RUN_SHELL, { command: multiline }))
      .toBe('Running shell: for f in *.log; do grep ERROR "$f" done');

    const longCommand = 'jq -r ".items[] | select(.status == \\"active\\") | .name" very-long-filename.json | sort | uniq -c';
    const label = getToolLabel(TOOL_RUN_SHELL, { command: longCommand });
    expect(label.startsWith('Running shell: ')).toBe(true);
    expect(label.endsWith('…')).toBe(true);
    expect(label.length).toBeLessThan(80);
  });

  it('preserves literal dollar variables inside shell commands without corrupting placeholders', () => {
    expect(getToolLabel(TOOL_RUN_SHELL, { command: "awk '{print $1, $2}' data.txt && echo $HOME" }))
      .toBe("Running shell: awk '{print $1, $2}' data.txt && echo $HOME");
  });

  it('falls back to generic shell label when command is missing, empty, non-string, or args is null/undefined', () => {
    expect(getToolLabel(TOOL_RUN_SHELL, {})).toBe('Running shell command');
    expect(getToolLabel(TOOL_RUN_SHELL, undefined)).toBe('Running shell command');
    expect(getToolLabel(TOOL_RUN_SHELL, null as unknown as Record<string, unknown>)).toBe('Running shell command');
    expect(getToolLabel(TOOL_RUN_SHELL, { command: '   \n\t  ' })).toBe('Running shell command');
    expect(getToolLabel(TOOL_RUN_SHELL, { command: 42 })).toBe('Running shell command');
  });
});
