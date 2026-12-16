import { describe, expect, it } from 'vitest';
import {
  canShowSystemCommands,
  filterSystemCommands,
  findSystemCommandToken,
  getSystemCommandHint,
  parseSystemCommand,
  SYSTEM_COMMANDS,
  SYSTEM_COMMAND_PILL_ICON_SVG,
  type SystemCommandName,
} from '@/components/chat/system-commands';
import type { ContextUsage } from '@/lib/ipc/protocol';

const describeCmd = (name: SystemCommandName): string => ({
  new: '开启新对话',
  clear: '清空当前上下文对话',
  compact: '压缩对话上下文',
  prune: '轻量瘦身旧工具输出',
  exit: '关闭侧边栏',
}[name]);

describe('parseSystemCommand', () => {
  it('识别句首的 5 条内置系统命令（大小写不敏感）', () => {
    expect(parseSystemCommand('/new')).toEqual({ name: 'new', args: '' });
    expect(parseSystemCommand('/clear')).toEqual({ name: 'clear', args: '' });
    expect(parseSystemCommand('/compact')).toEqual({ name: 'compact', args: '' });
    expect(parseSystemCommand('/prune')).toEqual({ name: 'prune', args: '' });
    expect(parseSystemCommand('/exit')).toEqual({ name: 'exit', args: '' });
    expect(parseSystemCommand('/CLEAR   ')).toEqual({ name: 'clear', args: '' });
  });

  it('/compact 支持尾随保留重点文本，其余无参命令带正文时不误拦', () => {
    expect(parseSystemCommand('/compact 保留报错堆栈和最终方案')).toEqual({
      name: 'compact',
      args: '保留报错堆栈和最终方案',
    });
    expect(parseSystemCommand('/compact   多行\n保留重点  ')).toEqual({
      name: 'compact',
      args: '多行\n保留重点',
    });
    expect(parseSystemCommand('/compact\n保留重点')).toEqual({
      name: 'compact',
      args: '保留重点',
    });
    expect(parseSystemCommand('/new feature request')).toBeNull();
    expect(parseSystemCommand('/clear the cache please')).toBeNull();
    expect(parseSystemCommand('/prune old branches')).toBeNull();
    expect(parseSystemCommand('/exit code 1')).toBeNull();
  });

  it('句中斜杠、URL、前导空格、未注册命令、非聊天草稿或附带附件时一律不触发', () => {
    expect(parseSystemCommand(' /clear')).toBeNull();
    expect(parseSystemCommand('请帮我看 https://example.com/new')).toBeNull();
    expect(parseSystemCommand('src/clear.ts')).toBeNull();
    expect(parseSystemCommand('/unknown')).toBeNull();
    expect(parseSystemCommand('/compact', { initialDraft: true })).toBeNull();
    expect(parseSystemCommand('/clear', { hasExtraContent: true })).toBeNull();
  });
});

describe('canShowSystemCommands', () => {
  it('仅在聊天模式、无附加内容，且句首输入 `/` 或空输入点 `/` 按钮时展示', () => {
    expect(canShowSystemCommands({
      slashToken: { from: 0, to: 1, filter: '' },
      slashSearch: null,
      value: '/',
    })).toBe(true);

    expect(canShowSystemCommands({
      slashToken: { from: 5, to: 9, filter: 'new' },
      slashSearch: null,
      value: 'path/new',
    })).toBe(false);

    // 句首键入 `/co` 但后面已有草稿正文：不展示系统命令，避免误清草稿
    expect(canShowSystemCommands({
      slashToken: { from: 0, to: 3, filter: 'co' },
      slashSearch: null,
      value: '/co hello',
    })).toBe(false);

    // 工具栏 `/` 按钮（零宽 token）在已有正文的光标 0 处点击：不展示系统命令
    expect(canShowSystemCommands({
      slashToken: { from: 0, to: 0, filter: '' },
      slashSearch: '',
      value: 'hello',
    })).toBe(false);

    // 工具栏 `/` 按钮在纯空白输入末尾点击：正常展示系统命令
    expect(canShowSystemCommands({
      slashToken: { from: 3, to: 3, filter: '' },
      slashSearch: '',
      value: '   ',
    })).toBe(true);

    expect(canShowSystemCommands({
      slashToken: null,
      slashSearch: '',
      value: '',
    })).toBe(true);

    expect(canShowSystemCommands({
      slashToken: null,
      slashSearch: '',
      value: 'hello',
    })).toBe(false);

    expect(canShowSystemCommands({
      initialDraft: true,
      slashToken: { from: 0, to: 1, filter: '' },
      slashSearch: null,
      value: '/',
    })).toBe(false);

    expect(canShowSystemCommands({
      hasExtraContent: true,
      slashToken: { from: 0, to: 1, filter: '' },
      slashSearch: null,
      value: '/',
    })).toBe(false);
  });
});

describe('filterSystemCommands & hints', () => {
  it('支持按命令名（含/不含 `/`）、英文关键字与本地化描述过滤', () => {
    expect(filterSystemCommands('', describeCmd).map(c => c.name)).toEqual(
      SYSTEM_COMMANDS.map(c => c.name),
    );
    expect(filterSystemCommands('/com', describeCmd).map(c => c.name)).toEqual(['compact']);
    expect(filterSystemCommands('清空', describeCmd).map(c => c.name)).toEqual(['clear']);
    expect(filterSystemCommands('侧边栏', describeCmd).map(c => c.name)).toEqual(['exit']);
    expect(filterSystemCommands('reset', describeCmd).map(c => c.name)).toEqual(['clear']);
  });

  it('为 /compact 与 /prune 计算右侧实时提示', () => {
    const usage: ContextUsage = {
      tokens: 82_000,
      contextWindow: 100_000,
      triggerTokens: 80_000,
      hardLimitTokens: 92_000,
      mode: 'ask',
      toolTokens: 60_000,
      reclaimableToolTokens: 12_400,
      compactable: true,
      promptRecommended: true,
    };
    expect(getSystemCommandHint('compact', usage)).toBe('82%');
    expect(getSystemCommandHint('prune', usage)).toBe('~12.4K');
    expect(getSystemCommandHint('new', usage)).toBeNull();
    expect(getSystemCommandHint('prune', { ...usage, reclaimableToolTokens: 0 })).toBeNull();
    expect(getSystemCommandHint('compact', null)).toBeNull();
  });
});

describe('findSystemCommandToken & pill icons', () => {
  it('句首有效系统命令返回 [0, /name.length) 区间，且与 parseSystemCommand 判定严格一致', () => {
    expect(findSystemCommandToken('/clear')).toEqual({ name: 'clear', from: 0, to: 6 });
    expect(findSystemCommandToken('/clear', { requireDelimiter: true })).toBeNull();
    expect(findSystemCommandToken('/clear ', { requireDelimiter: true })).toEqual({ name: 'clear', from: 0, to: 6 });
    expect(findSystemCommandToken('/clear\n', { requireDelimiter: true })).toEqual({ name: 'clear', from: 0, to: 6 });
    expect(findSystemCommandToken('/clear ')).toEqual({ name: 'clear', from: 0, to: 6 });
    expect(findSystemCommandToken('/CLEAR  ')).toEqual({ name: 'clear', from: 0, to: 6 });
    expect(findSystemCommandToken('/compact 保留 API 设计')).toEqual({ name: 'compact', from: 0, to: 8 });
    expect(findSystemCommandToken('/clear extra text')).toBeNull();
    expect(findSystemCommandToken('/unknown')).toBeNull();
    expect(findSystemCommandToken('/clear', { initialDraft: true })).toBeNull();
    expect(findSystemCommandToken('/clear', { hasExtraContent: true })).toBeNull();
  });

  it('每条内置系统命令都有对应的内联 pill SVG 图标', () => {
    for (const cmd of SYSTEM_COMMANDS) {
      expect(SYSTEM_COMMAND_PILL_ICON_SVG[cmd.name]).toContain('<svg');
    }
  });
});
