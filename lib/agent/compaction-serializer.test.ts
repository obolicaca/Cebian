import { describe, expect, it } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  extractDeterministicSkeleton,
  serializeForArchive,
  serializeForSummary,
  truncateHeadTail,
} from '@/lib/agent/compaction-serializer';

const user = (text: string): AgentMessage =>
  ({ role: 'user', content: [{ type: 'text', text }], timestamp: 1 }) as AgentMessage;

const assistantWithThinking = (thinking: string, text: string): AgentMessage =>
  ({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking },
      { type: 'text', text },
    ],
    timestamp: 2,
    stopReason: 'stop',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
  }) as unknown as AgentMessage;

const caller = (id: string, name: string, args: Record<string, unknown>): AgentMessage =>
  ({
    role: 'assistant',
    content: [{ type: 'toolCall', id, name, arguments: args }],
    timestamp: 2,
    stopReason: 'toolUse',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
  }) as unknown as AgentMessage;

const toolText = (id: string, toolName: string, text: string, isError = false): AgentMessage =>
  ({
    role: 'toolResult',
    toolCallId: id,
    toolName,
    content: [{ type: 'text', text }],
    isError,
    timestamp: 3,
  }) as unknown as AgentMessage;

const toolImage = (id: string, toolName = 'screenshot'): AgentMessage =>
  ({
    role: 'toolResult',
    toolCallId: id,
    toolName,
    content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
    isError: false,
    timestamp: 3,
  }) as unknown as AgentMessage;

describe('truncateHeadTail', () => {
  it('按头部 40% + 尾部 60% 截断，保留开头上下文与结尾报错堆栈/结论', () => {
    const head = 'HEAD_BEGIN_' + 'A'.repeat(2_000);
    const tail = 'B'.repeat(2_000) + '_TAIL_STACK_ERROR:42';
    const out = truncateHeadTail(head + tail, 1_000);
    expect(out).toContain('HEAD_BEGIN_');
    expect(out).toContain('_TAIL_STACK_ERROR:42');
    expect(out).toContain('characters omitted');
    // 尾部保留比例高于头部
    const [firstPart, secondPart] = out.split('characters omitted');
    expect(secondPart.length).toBeGreaterThan(firstPart.length);
  });
});

describe('serializeForSummary', () => {
  it('剥离历史 thinking 块，注入工具名/目标/状态与图片语义占位', () => {
    const longOutput = 'START_DOC_' + '段落内容'.repeat(1_200) + '_FINAL_TOTAL_9980';
    const messages: AgentMessage[] = [
      user('请帮我核对账单和截图'),
      assistantWithThinking('这是被推翻的废思考内容_SHOULD_NOT_APPEAR', '好的，开始读取页面'),
      caller('c1', 'read_page', { url: 'https://example.com/invoice' }),
      toolText('c1', 'read_page', longOutput),
      caller('c2', 'screenshot', { tabId: 7 }),
      toolImage('c2'),
    ];
    const text = serializeForSummary(messages);
    expect(text).not.toContain('SHOULD_NOT_APPEAR');
    expect(text).toContain('[Assistant]: 好的，开始读取页面');
    expect(text).toContain('[Tool result · read_page(url="https://example.com/invoice") · status=ok]:');
    expect(text).toContain('START_DOC_');
    expect(text).toContain('_FINAL_TOTAL_9980');
    expect(text).toContain('[Tool result · screenshot(tabId=7) · status=ok]: [Image output: image/png]');
  });

  it('同目标先报错后成功时，把旧失败重试折叠标注为 later resolved', () => {
    const messages: AgentMessage[] = [
      user('读取文件'),
      caller('r1', 'fs_read_file', { path: '/workspaces/s1/a.ts' }),
      toolText('r1', 'fs_read_file', 'noise '.repeat(200) + 'ENOENT first try', true),
      caller('r2', 'fs_read_file', { path: '/workspaces/s1/a.ts' }),
      toolText('r2', 'fs_read_file', 'export const ok = true;', false),
    ];
    const text = serializeForSummary(messages);
    expect(text).toContain('earlier failed attempt, later resolved');
    expect(text).toContain('ENOENT first try');
    expect(text).not.toContain('noise '.repeat(100));
    expect(text).toContain('export const ok = true;');
  });
  it('同工具但不同参数的无关报错不会被误标为 later resolved，畸形块也不会抛错', () => {
    const messages: AgentMessage[] = [
      user('跑两段不同脚本'),
      caller('p1', 'run_python', { code: 'db_query()' }),
      toolText('p1', 'run_python', 'ConnectionRefusedError: real blocker', true),
      caller('p2', 'run_python', { code: 'print(1)' }),
      toolText('p2', 'run_python', '1', false),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: null },
          { type: 'toolCall', id: 's1', name: 'custom', arguments: '{"raw":true}' },
        ],
        timestamp: 4,
        stopReason: 'toolUse',
      } as unknown as AgentMessage,
      toolText('s1', 'custom', '', true),
    ];
    const text = serializeForSummary(messages);
    expect(text).toContain('ConnectionRefusedError: real blocker');
    expect(text).not.toContain('earlier failed attempt, later resolved');
    expect(text).toContain('custom({"raw":true})');
    expect(text).toContain('[Tool result · custom · status=error]: (empty)');
    expect(serializeForArchive([])).toBe('');
    expect(truncateHeadTail('hello', 0)).toBe('');
  });
});

describe('serializeForArchive & extractDeterministicSkeleton', () => {
  it('serializeForArchive 保留工具输出全文不截断；extractDeterministicSkeleton 保留用户诉求、路径与报错尾', () => {
    const huge = 'BEGIN_' + 'X'.repeat(8_000) + '_END_EXACT_VALUE_777';
    const messages: AgentMessage[] = [
      user('帮我定位 db.ts 报错'),
      caller('c1', 'fs_read_file', { path: '/workspaces/s1/db.ts' }),
      toolText('c1', 'fs_read_file', huge, false),
      caller('c2', 'execute_js', { command: 'test' }),
      toolText('c2', 'execute_js', 'prefix '.repeat(100) + 'TypeError: boom at db.ts:88', true),
      assistantWithThinking('hidden', '根因在 db.ts 第 88 行'),
    ];

    const archive = serializeForArchive(messages);
    expect(archive).toContain(huge);
    expect(archive).not.toContain('hidden');

    const skeleton = extractDeterministicSkeleton(messages);
    expect(skeleton).toContain('帮我定位 db.ts 报错');
    expect(skeleton).toContain('fs_read_file(path="/workspaces/s1/db.ts")');
    expect(skeleton).toContain('TypeError: boom at db.ts:88');
    expect(skeleton).toContain('根因在 db.ts 第 88 行');
  });
});
