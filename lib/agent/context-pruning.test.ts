import { describe, expect, it } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  measurePrunableContext,
  pruneOldToolResults,
  shouldAutoMicroCompact,
} from '@/lib/agent/context-pruning';

const user = (text: string): AgentMessage =>
  ({ role: 'user', content: [{ type: 'text', text }], timestamp: 1 }) as AgentMessage;

const assistantText = (text: string): AgentMessage =>
  ({
    role: 'assistant',
    content: [{ type: 'text', text }],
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
    content: [{ type: 'image', data: 'base64-payload', mimeType: 'image/png' }],
    isError: false,
    timestamp: 3,
  }) as unknown as AgentMessage;

describe('pruneOldToolResults (Layer 1 Observation Masking)', () => {
  it('折叠保护窗口外的旧大网页输出并附 VFS 归档路径，同时完整保留最近 2 轮工具结果', async () => {
    const oldBody = 'HEAD_MARKER_' + '网页正文'.repeat(1_000) + '_TAIL_MARKER';
    const recentBody = 'RECENT_CONTENT_' + '近期正文'.repeat(1_000);
    const messages: AgentMessage[] = [
      user('第 1 轮：读取文档'),
      caller('c1', 'read_page', { url: 'https://example.com/doc' }),
      toolText('c1', 'read_page', oldBody),
      assistantText('已读完第一页'),
      user('第 2 轮：继续分析'),
      caller('c2', 'read_page', { url: 'https://example.com/page2' }),
      toolText('c2', 'read_page', recentBody),
      assistantText('已读完第二页'),
      user('第 3 轮：给出结论'),
      assistantText('最终结论'),
    ];

    const measure = measurePrunableContext(messages);
    expect(measure.prunableCount).toBe(1);
    expect(measure.reclaimableToolTokens).toBeGreaterThan(3_000);

    const archived: string[] = [];
    const result = await pruneOldToolResults(messages, {
      archiveWriter: async (entry) => {
        const p = `/workspaces/s1/.context-archive/tool-${entry.index}-${entry.toolName}.txt`;
        archived.push(p);
        return p;
      },
    });

    expect(result.prunedCount).toBe(1);
    expect(result.savedTokens).toBeGreaterThan(3_000);
    expect(result.archivedPaths).toEqual(archived);
    // 第 1 轮的旧工具结果被折叠，但保留头尾预览与归档路径
    const prunedText = (result.messages[2] as unknown as { content: Array<{ text: string }> }).content[0].text;
    expect(prunedText).toContain('[Compacted toolResult: read_page(url="https://example.com/doc")');
    expect(prunedText).toContain('HEAD_MARKER_');
    expect(prunedText).toContain('_TAIL_MARKER');
    expect(prunedText).toContain('archived=/workspaces/s1/.context-archive/tool-2-read_page.txt');
    // 第 2 轮（保护窗口内）的工具结果原封不动
    expect(result.messages[6]).toBe(messages[6]);

    // 幂等性：再次执行不会重复折叠或改写前缀（保护 Prompt Cache）
    const second = await pruneOldToolResults(result.messages);
    expect(second.prunedCount).toBe(0);
    expect(second.messages).toEqual(result.messages);
  });

  it('高权重保护报错工具结果尾部（保留最后 600 字符堆栈），不丢失错误根因', async () => {
    const noisyPrefix = 'log line\n'.repeat(300);
    const stackTail = 'Error: ECONNREFUSED 127.0.0.1:5432\n    at connect (db.ts:42:11)\n    at main (index.ts:10:5)';
    const messages: AgentMessage[] = [
      user('第 1 轮'),
      caller('e1', 'execute_js', { command: 'run-db' }),
      toolText('e1', 'execute_js', noisyPrefix + stackTail, true),
      assistantText('失败了'),
      user('第 2 轮'),
      assistantText('修复中'),
      user('第 3 轮'),
      assistantText('验证'),
    ];

    const result = await pruneOldToolResults(messages);
    expect(result.prunedCount).toBe(1);
    const stub = (result.messages[2] as unknown as { content: Array<{ text: string }> }).content[0].text;
    expect(stub).toContain('status=error');
    expect(stub).toContain('ECONNREFUSED 127.0.0.1:5432');
    expect(stub).toContain('at main (index.ts:10:5)');
  });

  it('剥离保护窗口外的旧截图图片块，释放 1200 token/张，保护近期截图', async () => {
    const messages: AgentMessage[] = [
      user('第 1 轮截图'),
      caller('s1', 'screenshot', { tabId: 1 }),
      toolImage('s1'),
      assistantText('旧截图已看'),
      user('第 2 轮截图'),
      caller('s2', 'screenshot', { tabId: 2 }),
      toolImage('s2'),
      assistantText('新截图已看'),
      user('第 3 轮'),
      assistantText('总结'),
    ];

    const result = await pruneOldToolResults(messages);
    expect(result.prunedCount).toBe(1);
    expect(result.strippedImageCount).toBe(1);
    expect(result.savedTokens).toBeGreaterThan(1_100);
    const oldStub = (result.messages[2] as unknown as { content: Array<{ text: string }> }).content[0].text;
    expect(oldStub).toContain('[Compacted image: screenshot(tabId=1)');
    // 保护窗口内第 2 轮截图保持原样
    expect(result.messages[6]).toBe(messages[6]);
  });

  it('同目标读类工具存在更新成功调用时，旧结果直接折叠为 superseded（零信息损失）', async () => {
    const messages: AgentMessage[] = [
      user('帮我看同一个文件两次'),
      caller('r1', 'fs_read_file', { path: '/workspaces/s1/app.ts' }),
      toolText('r1', 'fs_read_file', 'const v = 1;\n'.repeat(120)),
      assistantText('修改一下'),
      caller('r2', 'fs_read_file', { path: '/workspaces/s1/app.ts' }),
      toolText('r2', 'fs_read_file', 'const v = 2;\n'.repeat(120)),
      assistantText('已确认最新版'),
    ];

    // 即使都在同一轮内，旧读取 r1 已被 r2 覆盖，直接标记 superseded
    const result = await pruneOldToolResults(messages);
    expect(result.supersededCount).toBe(1);
    const stub = (result.messages[2] as unknown as { content: Array<{ text: string }> }).content[0].text;
    expect(stub).toContain('[Superseded toolResult: fs_read_file(path="/workspaces/s1/app.ts")');
    // 最新读取 r2 原封不动保留
    expect(result.messages[5]).toBe(messages[5]);
  });

  it('不同行号/页码或跨过写入/导航变更的只读工具绝不误判为 superseded', async () => {
    const messages: AgentMessage[] = [
      user('分段读文件并修改后再重读'),
      caller('f1', 'fs_read_file', { path: '/workspaces/s1/app.ts', start_line: 1, end_line: 100 }),
      toolText('f1', 'fs_read_file', 'line1\n'.repeat(150)),
      caller('f2', 'fs_read_file', { path: '/workspaces/s1/app.ts', start_line: 101, end_line: 200 }),
      toolText('f2', 'fs_read_file', 'line2\n'.repeat(150)),
      caller('p1', 'pdf', { action: 'read', tabId: 42, pageRange: '1-5' }),
      toolText('p1', 'pdf', 'page1\n'.repeat(150)),
      caller('p2', 'pdf', { action: 'read', tabId: 42, pageRange: '6-10' }),
      toolText('p2', 'pdf', 'page6\n'.repeat(150)),
      caller('m1', 'fs_edit_file', { path: '/workspaces/s1/app.ts' }),
      toolText('m1', 'fs_edit_file', 'ok'),
      caller('f3', 'fs_read_file', { path: '/workspaces/s1/app.ts', start_line: 1, end_line: 100 }),
      toolText('f3', 'fs_read_file', 'updated\n'.repeat(150)),
      assistantText('完成'),
    ];

    const result = await pruneOldToolResults(messages);
    expect(result.supersededCount).toBe(0);
  });

  it('跨过 run_shell 调用的前后相同 fs_read_file 绝不误判为 superseded', async () => {
    const messages: AgentMessage[] = [
      user('先读文件，再跑 shell 改写，再重读'),
      caller('r1', 'fs_read_file', { path: '/workspaces/s1/data.csv' }),
      toolText('r1', 'fs_read_file', 'before\n'.repeat(150)),
      caller('sh1', 'run_shell', { command: 'sed -i "s/before/after/g" data.csv' }),
      toolText('sh1', 'run_shell', 'Exit code: 0\nWorking directory: /workspaces/s1\nDuration: 5ms\n\n(no output)'),
      caller('r2', 'fs_read_file', { path: '/workspaces/s1/data.csv' }),
      toolText('r2', 'fs_read_file', 'after\n'.repeat(150)),
      assistantText('已完成更新'),
    ];

    const result = await pruneOldToolResults(messages);
    expect(result.supersededCount).toBe(0);
    expect(result.messages[2]).toBe(messages[2]);
    expect(result.messages[6]).toBe(messages[6]);
  });

  it('短报错（无法净减 token）不调用 archiveWriter，估算与实际零分歧；AbortSignal 立即中止写盘', async () => {
    const shortError = 'Error detail line\n'.repeat(35); // ~630 chars <= 180 + 600 + 40
    const messages: AgentMessage[] = [
      user('第 1 轮'),
      caller('e1', 'execute_js', { command: 'test' }),
      toolText('e1', 'execute_js', shortError, true),
      assistantText('失败'),
      user('第 2 轮'),
      assistantText('继续'),
      user('第 3 轮'),
      assistantText('完成'),
    ];
    expect(measurePrunableContext(messages).prunableCount).toBe(0);
    let writeCalls = 0;
    const res = await pruneOldToolResults(messages, {
      archiveWriter: async () => {
        writeCalls++;
        return '/workspaces/s1/.context-archive/orphan.txt';
      },
    });
    expect(writeCalls).toBe(0);
    expect(res.prunedCount).toBe(0);
    expect(res.archivedPaths).toEqual([]);

    // AbortSignal 已中止时不触发任何写盘
    const bigMessages: AgentMessage[] = [
      user('第 1 轮'),
      caller('b1', 'read_page', { tabId: 1 }),
      toolText('b1', 'read_page', '正文'.repeat(1_000)),
      assistantText('ok'),
      user('第 2 轮'),
      assistantText('ok'),
      user('第 3 轮'),
      assistantText('ok'),
    ];
    const controller = new AbortController();
    controller.abort();
    const aborted = await pruneOldToolResults(bigMessages, {
      signal: controller.signal,
      archiveWriter: async () => {
        writeCalls++;
        return '/workspaces/s1/.context-archive/should-not-write.txt';
      },
    });
    expect(writeCalls).toBe(0);
    expect(aborted.prunedCount).toBe(0);
  });

  it('shouldAutoMicroCompact 严格遵守开关、60% 水线与 ≥ 8%/2K 净收益门槛', () => {
    const settings = { enabled: true, thresholdPercent: 80, microCompaction: true };
    // 未到 60% 水线
    expect(shouldAutoMicroCompact({ settings, contextWindow: 100_000, tokens: 55_000, reclaimableToolTokens: 20_000 })).toBe(false);
    // 到了 60% 但净收益不到 8% (8,000)
    expect(shouldAutoMicroCompact({ settings, contextWindow: 100_000, tokens: 65_000, reclaimableToolTokens: 5_000 })).toBe(false);
    // 同时满足 60% 水线 + 净收益 >= 8%
    expect(shouldAutoMicroCompact({ settings, contextWindow: 100_000, tokens: 65_000, reclaimableToolTokens: 12_000 })).toBe(true);
    // 关闭 microCompaction 开关时恒为 false
    expect(shouldAutoMicroCompact({
      settings: { ...settings, microCompaction: false },
      contextWindow: 100_000,
      tokens: 75_000,
      reclaimableToolTokens: 40_000,
    })).toBe(false);
  });
});
