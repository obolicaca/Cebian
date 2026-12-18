import { describe, it, expect } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  createCompactionSummaryMessage,
  createDroppedHistoryMessage,
  createLightPruneMessage,
  renderSummaryForLlm,
} from '@/lib/agent/compaction-summary';
import { messageToEntryBody, projectEntries } from '@/lib/agent/session-projection';
import type { Entry } from '@/lib/shims/pi-harness/session/types';

const retained = [
  { role: 'user', content: [{ type: 'text', text: '保留的问题' }], timestamp: 1 },
] as unknown as AgentMessage[];

describe('createDroppedHistoryMessage', () => {
  it('没有旧摘要时 summary 为空串，dropped 置真，保留区原样挂上', () => {
    const msg = createDroppedHistoryMessage(1_234, retained);
    expect(msg.role).toBe('compactionSummary');
    expect(msg.summary).toBe('');
    expect(msg.dropped).toBe(true);
    expect(msg.tokensBefore).toBe(1_234);
    expect(msg.retainedTail).toEqual(retained);
  });

  it('带上一段仍然有效的摘要：这一轮失败的是合并，不是旧摘要作废', () => {
    const msg = createDroppedHistoryMessage(1_234, retained, '上一段摘要');
    expect(msg.summary).toBe('上一段摘要');
    expect(msg.dropped).toBe(true);
  });
});

describe('renderSummaryForLlm', () => {
  it('普通摘要渲染成 <summary>，不带丢弃说明', () => {
    const text = renderSummaryForLlm(createCompactionSummaryMessage('摘要正文', 10, retained));
    expect(text).toContain('<summary>\n摘要正文\n</summary>');
    expect(text).not.toContain('<context-note>');
  });

  it('无旧摘要的丢弃标记只发 <context-note>，绝不发空的 <summary></summary>', () => {
    // 这条是本模块最要紧的不变式：一旦漏判 dropped，空摘要会被包成
    // <summary></summary> 发出去，等于骗模型说早期上下文已经交代过，而且悄无声息。
    const text = renderSummaryForLlm(createDroppedHistoryMessage(10, retained));
    expect(text).toContain('<context-note>');
    expect(text).not.toContain('<summary>');
  });

  it('带旧摘要的丢弃标记两段都发：旧摘要仍然有效，只是新内容没压成', () => {
    const text = renderSummaryForLlm(createDroppedHistoryMessage(10, retained, '上一段摘要'));
    expect(text).toContain('<summary>\n上一段摘要\n</summary>');
    expect(text).toContain('<context-note>');
    expect(text.indexOf('<summary>')).toBeLessThan(text.indexOf('<context-note>'));
  });

  it('三种形态都带同一句行为指引，且不鼓励模型先回头问用户', () => {
    const texts = [
      renderSummaryForLlm(createCompactionSummaryMessage('摘要', 10, retained)),
      renderSummaryForLlm(createDroppedHistoryMessage(10, retained)),
      renderSummaryForLlm(createDroppedHistoryMessage(10, retained, '旧摘要')),
    ];
    for (const text of texts) {
      expect(text).toContain('Do not respond to it directly');
      expect(text).toContain('Only ask the user for a missing detail if it actually blocks you');
    }
  });

  it('无前序摘要的 Layer 1 轻量瘦身标记返回空串（不插入合成 user 摘要），带前序摘要时附 <archive-index>', () => {
    const lightOnly = createLightPruneMessage({
      tokensBefore: 40_000,
      tokensAfter: 8_000,
      durationMs: 3,
      prunedCount: 2,
      retainedTail: retained,
      archivePaths: ['/workspaces/s1/.context-archive/tool-001-read_page.txt'],
    });
    expect(renderSummaryForLlm(lightOnly)).toBe('');

    const lightWithPrev = createLightPruneMessage({
      tokensBefore: 40_000,
      tokensAfter: 10_000,
      durationMs: 3,
      prunedCount: 2,
      retainedTail: retained,
      carriedSummary: '之前的摘要',
      archivePaths: ['/workspaces/s1/.context-archive/tool-001-read_page.txt'],
    });
    const rendered = renderSummaryForLlm(lightWithPrev);
    expect(rendered).toContain('<summary>\n之前的摘要\n</summary>');
    expect(rendered).toContain('<archive-index>');
    expect(rendered).toContain('/workspaces/s1/.context-archive/tool-001-read_page.txt');

    // 前序为 dropped: true 时，轻量瘦身必须延续 <context-note> 不可隐瞒丢弃事实
    const lightAfterDropped = createLightPruneMessage({
      tokensBefore: 40_000,
      tokensAfter: 9_000,
      durationMs: 2,
      prunedCount: 1,
      retainedTail: retained,
      carriedDropped: true,
    });
    const renderedDropped = renderSummaryForLlm(lightAfterDropped);
    expect(renderedDropped).toContain('<context-note>');
    expect(renderedDropped).not.toContain('<summary>');

    // 时间戳严格大于 retainedTail 中最新时间戳，防止同毫秒复用旧 usage 锚点
    const futureRetained = [
      { role: 'user', content: [{ type: 'text', text: 'future' }], timestamp: Date.now() + 60_000 },
    ] as unknown as AgentMessage[];
    const stamped = createLightPruneMessage({
      tokensBefore: 10_000,
      tokensAfter: 2_000,
      durationMs: 1,
      prunedCount: 1,
      retainedTail: futureRetained,
    });
    expect(stamped.timestamp).toBeGreaterThan(futureRetained[0].timestamp);
  });

  it('轻量瘦身与元数据字段经 session-projection 往返持久化无损保留', () => {
    const msg = createLightPruneMessage({
      tokensBefore: 50_000,
      tokensAfter: 9_500,
      durationMs: 4,
      prunedCount: 3,
      retainedTail: retained,
      archivePaths: ['/workspaces/s1/.context-archive/tool-002-inspect.txt'],
    });
    const body = messageToEntryBody(msg);
    expect(body.type).toBe('compaction');
    const entry = {
      ...body,
      id: 'e1',
      seq: 1,
      parentId: null,
      timestamp: msg.timestamp,
    } as Entry;
    const { messages } = projectEntries([entry]);
    expect(messages[0]).toMatchObject({
      role: 'compactionSummary',
      strategy: 'light',
      tokensBefore: 50_000,
      tokensAfter: 9_500,
      durationMs: 4,
      prunedCount: 3,
      archivedCount: 1,
      archivePaths: ['/workspaces/s1/.context-archive/tool-002-inspect.txt'],
    });
  });
});
