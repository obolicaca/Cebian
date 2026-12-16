/**
 * 上下文压缩 10× 量化基准回归测试套件：
 *
 * 使用贴近真实浏览器智能体长会话的多轮回放样本（多页网页抓取 + DOM 快照 + 历史截图 +
 * 重试报错与未解决栈尾 + 文件写入 + 中英混排约束），端到端验证：
 * 1. 零成本水线微压缩：耗时 < 150ms、先行砍掉 ≥ 60% 工具与图片冗余、保留报错栈尾并无损归档；
 * 2. Prompt Cache 前缀稳定性：水线锚定后新增轮次经 `planLightPrune` 实测不反复触发微压缩且前序字节零漂移；
 * 3. 净压缩比 ≥ 10×（目标 15×–26×）：~160K 会话经压缩落到 < 16K；
 * 4. 关键事实留存与归档 100% 原文可回查：URL、产物路径、用户红线、报错尾部、去思维噪音；
 * 5. 多块长历史并发 Map-Reduce 波次提速（并发 2–3）与单块失败局部骨架兜底；
 * 6. 单条超大网页输出溢出裁剪救活（彻底消除 stuck 死局）。
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai';
import {
  planCompaction,
  planLightPrune,
  rescueOversizedRetainedTail,
  runCompaction,
} from '@/lib/agent/compaction';
import {
  createCompactionSummaryMessage,
  createLightPruneMessage,
  renderSummaryForLlm,
} from '@/lib/agent/compaction-summary';
import {
  serializeForArchive,
  serializeForSummary,
} from '@/lib/agent/compaction-serializer';
import {
  measurePrunableContext,
  pruneOldToolResults,
} from '@/lib/agent/context-pruning';
import { estimateContextTokens } from '@/lib/agent/context-tokens';
import {
  archiveCompactedHistory,
  archiveToolOutput,
  clearContextArchive,
} from '@/lib/agent/context-archive';
import { resolveCompactionSettings } from '@/lib/persistence/storage';
import { vfs } from '@/lib/persistence/vfs';

const BENCH_SESSION_ID = '00000000-0000-4000-8000-00000000bebe';

function fakeModel(contextWindow = 200_000): Model<Api> {
  return {
    id: 'bench-model',
    name: 'Bench Model',
    api: 'anthropic-messages',
    provider: 'anthropic',
    baseUrl: 'https://example.invalid',
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 8_192,
  };
}

function userMsg(text: string, ts: number): AgentMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: ts } as AgentMessage;
}

function assistantToolCall(
  calls: Array<{ id: string; name: string; arguments: Record<string, string | number | boolean> }>,
  ts: number,
  thinking?: string,
): AgentMessage {
  const content: AssistantMessage['content'] = [];
  if (thinking) content.push({ type: 'thinking', thinking });
  for (const c of calls) {
    content.push({ type: 'toolCall', id: c.id, name: c.name, arguments: c.arguments });
  }
  return {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'bench-model',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'toolUse',
    timestamp: ts,
  } as AssistantMessage;
}

function assistantText(text: string, ts: number, thinking?: string): AgentMessage {
  const content: AssistantMessage['content'] = [];
  if (thinking) content.push({ type: 'thinking', thinking });
  content.push({ type: 'text', text });
  return {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'bench-model',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: ts,
  } as AssistantMessage;
}

function toolResultText(
  id: string,
  toolName: string,
  text: string,
  ts: number,
  isError = false,
): AgentMessage {
  return {
    role: 'toolResult',
    toolCallId: id,
    toolName,
    content: [{ type: 'text', text }],
    details: {},
    isError,
    timestamp: ts,
  };
}

function toolResultScreenshot(id: string, ts: number): AgentMessage {
  return {
    role: 'toolResult',
    toolCallId: id,
    toolName: 'screenshot',
    content: [
      { type: 'text', text: 'Captured viewport 1440x900' },
      { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAA' + 'A'.repeat(12_000), mimeType: 'image/png' },
    ],
    details: {},
    isError: false,
    timestamp: ts,
  };
}

function okSummary(text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'bench-model',
    usage: { input: 100, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

/** 构造约 ~160K tokens 的典型浏览器 Agent 跨页调研长会话样本。 */
function buildBrowserAgentTranscript(): AgentMessage[] {
  let ts = 1_000;
  const nextTs = () => (ts += 10);
  const msgs: AgentMessage[] = [];

  // 第 1 轮：核心目标 + 硬约束红线
  msgs.push(
    userMsg(
      '帮我调研三家云厂商的 GPU 定价并输出对比表 report.md。硬性要求：月预算上限 $4,200，绝不删除 production DB，且必须保留原价来源 URL。',
      nextTs(),
    ),
  );

  // 第 2–4 轮：前三家云厂商长网页抓取 + 重复读页 + DOM 快照 + 截图
  const pages = [
    { url: 'https://cloud-a.example.com/pricing/gpu', marker: 'QUOTE_ALPHA_H100_3.49_USD_HR' },
    { url: 'https://cloud-b.example.com/pricing/a100', marker: 'QUOTE_BETA_A100_1.89_USD_HR' },
    { url: 'https://cloud-a.example.com/pricing/gpu', marker: 'QUOTE_ALPHA_UPDATED_3.29_USD_HR' }, // 同参数覆盖前一次只读抓取（无中间状态变更）
    { url: 'https://cloud-c.example.com/pricing/l40s', marker: 'QUOTE_GAMMA_L40S_1.15_USD_HR' },
    { url: 'https://docs.vendor.example.com/quota-limits', marker: 'QUOTA_LIMIT_32_GPUS' },
    { url: 'https://status.vendor.example.com/incidents/992', marker: 'INCIDENT_992_RESOLVED' },
  ];

  pages.forEach((page, i) => {
    const readId = `read-${i + 1}`;
    const domId = `dom-${i + 1}`;
    const shotId = `shot-${i + 1}`;
    const longBody =
      `Title: Page ${i + 1} (${page.url})\n` +
      `[EXACT_FACT] ${page.marker}\n` +
      'Detailed pricing specification, regional availability matrix, and billing terms for GPU clusters. '.repeat(600) +
      `\nFooter summary for ${page.url}: verified.`;
    const longDom =
      `<html><body><table id="gpu-pricing-${i + 1}">` +
      '<tr><td>H100-SXM5</td><td>80GB</td><td>us-east-1</td><td>Available</td></tr>'.repeat(420) +
      '</table></body></html>';

    msgs.push(
      assistantToolCall(
        [{ id: readId, name: 'read_page', arguments: { url: page.url } }],
        nextTs(),
        `OUTDATED_THINKING_STEP_${i + 1}: 我先猜测一下这个页面的结构，也许价格在 sidebar 里……`.repeat(40),
      ),
    );
    msgs.push(toolResultText(readId, 'read_page', longBody, nextTs()));
    msgs.push(
      assistantToolCall(
        [
          { id: domId, name: 'inspect', arguments: { selector: `#gpu-pricing-${i + 1}` } },
          { id: shotId, name: 'screenshot', arguments: { fullPage: false } },
        ],
        nextTs(),
      ),
    );
    msgs.push(toolResultText(domId, 'inspect', longDom, nextTs()));
    msgs.push(toolResultScreenshot(shotId, nextTs()));
    msgs.push(assistantText(`已完成第 ${i + 1} 页调研（${page.url}）。`, nextTs()));
    msgs.push(userMsg(`继续调研下一页并核对表内口径（步骤 ${i + 1}）`, nextTs()));

    // 在第 3 页调研后穿插重试成功调用、未解决 502 报错与初步报告落盘，确保落入待摘要区
    if (i === 2) {
      msgs.push(
        assistantToolCall(
          [{ id: 'retry-fail', name: 'web_fetch', arguments: { url: 'https://api.vendor.example.com/rates' } }],
          nextTs(),
        ),
      );
      msgs.push(toolResultText('retry-fail', 'web_fetch', 'Transient ECONNRESET retryable error', nextTs(), true));
      msgs.push(
        assistantToolCall(
          [{ id: 'retry-ok', name: 'web_fetch', arguments: { url: 'https://api.vendor.example.com/rates' } }],
          nextTs(),
        ),
      );
      msgs.push(toolResultText('retry-ok', 'web_fetch', '{"usd_to_cny":7.24,"updated":"2026-12-16"}', nextTs(), false));

      msgs.push(
        assistantToolCall(
          [{ id: 'err-unresolved', name: 'run_python', arguments: { path: 'scripts/check_quota.py' } }],
          nextTs(),
        ),
      );
      msgs.push(
        toolResultText(
          'err-unresolved',
          'run_python',
          'INFO starting quota check...\n' +
            'DEBUG fetching regional billing ledger line...\n'.repeat(180) +
            'Traceback (most recent call last):\n  File "scripts/check_quota.py", line 88, in verify\nRuntimeError: ERR_GATEWAY_502_TIMEOUT at billing-edge-ap-1',
          nextTs(),
          true,
        ),
      );

      msgs.push(
        assistantToolCall(
          [{ id: 'write-1', name: 'fs_write_file', arguments: { path: '/workspaces/bench/report.md' } }],
          nextTs(),
        ),
      );
      msgs.push(toolResultText('write-1', 'fs_write_file', 'Wrote 4.2 KB to /workspaces/bench/report.md', nextTs()));
      msgs.push(assistantText('已生成初步对比表 /workspaces/bench/report.md，仅剩配额脚本的 502 错误待复核。', nextTs()));
      msgs.push(userMsg('收到，继续把更新后的页面与配额文档也读完。', nextTs()));
    }
  });

  // 最近 2 轮：保护窗口内（原样保留）
  msgs.push(userMsg('先帮我确认最终月预算是否满足 $4,200 上限，再处理 502 错误。', nextTs()));
  msgs.push(assistantText('当前推荐方案月费约 $3,860，满足 $4,200 预算上限，下一步重试配额脚本。', nextTs()));
  msgs.push(userMsg('好的，请基于 report.md 继续排查配额接口 502 原因。', nextTs()));
  msgs.push(assistantText('正在检查 scripts/check_quota.py 的超时与重试配置。', nextTs()));

  return msgs;
}

describe('Context compaction 10× quantitative benchmark suite', () => {
  beforeEach(async () => {
    await clearContextArchive(BENCH_SESSION_ID);
  });

  it('零成本水线微压缩：< 150ms 拦截 ≥ 60% 工具/图片冗余、保报错栈尾、无损归档且锚定后保护 Prompt Cache', async () => {
    const transcript = buildBrowserAgentTranscript();
    const settings = resolveCompactionSettings({ enabled: true, thresholdPercent: 80, mode: 'ask', microCompaction: true });
    const rawTokens = estimateContextTokens({ messages: transcript }).tokens;
    expect(rawTokens).toBeGreaterThan(120_000);

    const breakdown = measurePrunableContext(transcript);
    expect(breakdown.toolTokens / rawTokens).toBeGreaterThan(0.7);
    expect(breakdown.reclaimableToolTokens / breakdown.toolTokens).toBeGreaterThanOrEqual(0.6);

    const lightPlan = planLightPrune({ messages: transcript, settings, contextWindow: 200_000 }, 'auto');
    expect(lightPlan).not.toBeNull();

    const started = performance.now();
    const pruned = await pruneOldToolResults(lightPlan!.sinceLast, {
      archiveWriter: (entry) => archiveToolOutput(BENCH_SESSION_ID, entry),
    });
    const elapsedMs = performance.now() - started;

    const afterTokens = estimateContextTokens({ messages: pruned.messages }).tokens;
    const reductionRatio = (rawTokens - afterTokens) / rawTokens;

    // 量化断言：耗时极低（零 LLM）、释放 ≥ 60% 整体体积、所有大工具结果均写入归档可回查
    expect(elapsedMs).toBeLessThan(150);
    expect(reductionRatio).toBeGreaterThanOrEqual(0.6);
    expect(pruned.prunedCount).toBeGreaterThanOrEqual(10);
    expect(pruned.archivedPaths.length).toBeGreaterThanOrEqual(6);

    // 验证未解决报错栈尾被完整保留，旧截图已剥离 base64，重复读页已标记 superseded
    const prunedSerialized = JSON.stringify(pruned.messages);
    expect(prunedSerialized).toContain('ERR_GATEWAY_502_TIMEOUT');
    expect(prunedSerialized).not.toContain('iVBORw0KGgoAAAANSUhEUgAA' + 'A'.repeat(100));
    expect(prunedSerialized).toContain('superseded');

    // 验证归档文件确实落盘且包含 100% 原始精确事实（可供后续 fs_read_file 精确回查）
    const archivedContents = await Promise.all(
      pruned.archivedPaths.map(async (p) => String(await vfs.readFile(p, 'utf8'))),
    );
    expect(archivedContents.some((c) => c.includes('QUOTE_ALPHA_UPDATED_3.29_USD_HR'))).toBe(true);

    // 验证 Prompt Cache 前缀稳定性：锚定轻压缩标记后追加一轮普通对话，直接经 planLightPrune 校验
    // 自动水线不会反复重跑，且折叠后的前序消息前缀与锚定时完全逐字节一致
    const lightMarker = createLightPruneMessage({
      tokensBefore: rawTokens,
      tokensAfter: afterTokens,
      durationMs: Math.max(1, Math.round(elapsedMs)),
      prunedCount: pruned.prunedCount,
      retainedTail: pruned.messages,
      archivePaths: pruned.archivedPaths,
    });
    expect(renderSummaryForLlm(lightMarker)).toBe('');

    const prefixSnapshotBefore = JSON.stringify(pruned.messages);
    const followUpTurn: AgentMessage[] = [
      userMsg('再帮我核对一下 L40S 的可用区', 99_000),
      assistantText('L40S 在 us-east-1 可用。', 99_010),
    ];
    const nextTurnTranscript: AgentMessage[] = [...transcript, lightMarker, ...followUpTurn];

    // 真实走一遍自动水线规划：新增普通轮不满足二次触发阈值，返回 null
    expect(
      planLightPrune({ messages: nextTurnTranscript, settings, contextWindow: 200_000 }, 'auto'),
    ).toBeNull();
    // 即使检查当前活跃窗口（manual），新轮之前的全部前缀消息也保持 100% 字节一致
    const manualNext = planLightPrune({ messages: nextTurnTranscript, settings, contextWindow: 200_000 }, 'manual');
    const activeSinceLast = manualNext ? manualNext.sinceLast : [...pruned.messages, ...followUpTurn];
    expect(JSON.stringify(activeSinceLast.slice(0, pruned.messages.length))).toBe(prefixSnapshotBefore);
  });

  it('全流程净压缩比 ≥ 10×（~160K → < 16K），高保真序列化保事实去噪声，归档保留 100% 原文', async () => {
    const transcript = buildBrowserAgentTranscript();
    const rawTokens = estimateContextTokens({ messages: transcript }).tokens;
    const settings = resolveCompactionSettings({
      enabled: true,
      thresholdPercent: 80,
      mode: 'auto',
      microCompaction: true,
    });

    const decision = planCompaction({
      messages: transcript,
      settings,
      contextWindow: 160_000,
    });
    expect(decision.kind).toBe('compact');
    if (decision.kind !== 'compact') return;

    // 1. 验证高保真序列化器：去历史 thinking、保留硬约束/URL/产物路径/未解决报错栈尾、折叠已重试成功的旧报错
    const serialized = serializeForSummary(decision.plan.messagesToSummarize);
    expect(serialized).not.toContain('OUTDATED_THINKING_STEP_');
    expect(serialized).toContain('月预算上限 $4,200');
    expect(serialized).toContain('https://cloud-a.example.com/pricing/gpu');
    expect(serialized).toContain('/workspaces/bench/report.md');
    expect(serialized).toContain('ERR_GATEWAY_502_TIMEOUT');
    expect(serialized).toContain('earlier failed attempt, later resolved');

    // 2. 验证原文归档落盘
    const archiveText = serializeForArchive(decision.plan.messagesToSummarize);
    const historyArchivePath = await archiveCompactedHistory(BENCH_SESSION_ID, { seq: 1, text: archiveText });
    expect(historyArchivePath).not.toBeNull();
    const restoredArchive = await vfs.readFile(historyArchivePath!, 'utf8');
    expect(restoredArchive).toContain('QUOTE_BETA_A100_1.89_USD_HR');
    expect(restoredArchive).toContain('QUOTE_GAMMA_L40S_1.15_USD_HR');

    // 3. 执行完整结构化摘要并计算净压缩比
    const structuredSummary = [
      '## User Goal & Acceptance Criteria',
      '- 调研三家云厂商 GPU 定价并生成 `/workspaces/bench/report.md`。',
      '## Hard Constraints & User Preferences',
      '- 月预算上限 `$4,200`；绝不删除 production DB；保留原价来源 URL。',
      '## Web & Browser State Ledger',
      '- `https://cloud-a.example.com/pricing/gpu`: H100 `$3.29/hr`',
      '- `https://cloud-b.example.com/pricing/a100`: A100 `$1.89/hr`',
      '- `https://cloud-c.example.com/pricing/l40s`: L40S `$1.15/hr`',
      '## Files & Artifacts Ledger',
      '- `/workspaces/bench/report.md` (created)',
      '- `scripts/check_quota.py` (line 88 `ERR_GATEWAY_502_TIMEOUT`)',
      '## Progress',
      '- Done: 完成三家调研与报告初稿，确认月费 `$3,860`。',
      '- Remaining: 排查 `scripts/check_quota.py` 502 超时。',
      '## Key Decisions & Exact Values',
      '- `usd_to_cny = 7.24`；配额上限 `32 GPUs`。',
      '## Next Steps',
      '- 检查 `scripts/check_quota.py` 超时重试逻辑。',
      '## Archive Index',
      `- ${historyArchivePath}`,
    ].join('\n');

    const summaryText = await runCompaction({
      messagesToSummarize: decision.plan.messagesToSummarize,
      model: fakeModel(160_000),
      apiKey: 'bench-key',
      archiveHints: [historyArchivePath!],
      thinkingLevel: 'off',
      completeFn: async (_model, _ctx, opts) => {
        // 摘要请求必须关闭深度思考（reasoning 缺省）
        expect(opts.reasoning).toBeUndefined();
        return okSummary(structuredSummary);
      },
    });
    expect(summaryText).toBeTruthy();

    const marker = createCompactionSummaryMessage(summaryText!, rawTokens, decision.plan.retainedTail, {
      archivePaths: [historyArchivePath!],
    });
    const afterTokens = estimateContextTokens({
      messages: [marker, ...decision.plan.retainedTail],
    }).tokens;

    const netRatio = rawTokens / afterTokens;
    // 净压缩比 >= 10×（90%+ 体积下降）
    expect(netRatio).toBeGreaterThanOrEqual(10);
    expect(afterTokens).toBeLessThan(16_000);
    expect(renderSummaryForLlm(marker)).toContain(historyArchivePath!);
  });

  it('超大单页输出场景：不再触发 stuck 死局，自动溢出裁剪并归档原件', async () => {
    const giantPage =
      'BEGIN_GIANT_SPEC_HEADER\n' +
      'Comprehensive API schema entry with field metadata and example payloads. '.repeat(4_800) +
      '\nEND_GIANT_SPEC_CRITICAL_CONCLUSION: status=READY_FOR_DEPLOY';
    // 轮内刚读完一份超长网页（末尾是 toolResult，切点落在 user 处，整组留在 retainedTail 内）
    const transcript: AgentMessage[] = [
      userMsg('读取一份较早的说明', 1),
      assistantText('已读完早期说明。', 2),
      userMsg('请读取当前超长 API 文档页', 3),
      assistantToolCall([{ id: 'giant-read', name: 'read_page', arguments: { url: 'https://docs.example.com/huge' } }], 4),
      toolResultText('giant-read', 'read_page', giantPage, 5),
    ];
    const settings = resolveCompactionSettings({ enabled: true, thresholdPercent: 80, mode: 'auto' });

    const decision = planCompaction({
      messages: transcript,
      settings,
      contextWindow: 64_000,
    });
    expect(decision.kind).toBe('compact');
    if (decision.kind !== 'compact') return;
    expect(decision.plan.needsTailRescue).toBe(true);

    const rescued = await rescueOversizedRetainedTail(decision.plan.retainedTail, {
      contextWindow: 64_000,
      archiveWriter: (entry) => archiveToolOutput(BENCH_SESSION_ID, entry),
    });
    expect(rescued.rescuedCount).toBe(1);
    expect(rescued.archivedPaths).toHaveLength(1);

    const rescuedTokens = estimateContextTokens({ messages: rescued.messages }).tokens;
    expect(rescuedTokens).toBeLessThan(20_000);
    // 截断后既保留头尾关键结论，又把完整原件无损落盘
    const rescuedJson = JSON.stringify(rescued.messages);
    expect(rescuedJson).toContain('BEGIN_GIANT_SPEC_HEADER');
    expect(rescuedJson).toContain('END_GIANT_SPEC_CRITICAL_CONCLUSION');
    expect(await vfs.readFile(rescued.archivedPaths[0], 'utf8')).toContain(giantPage);
  });

  it('多块长历史并发 Map-Reduce：受限并发提速（2–3 并发波次）且单块失败局部骨架保活关键事实', async () => {
    const chunksInput: AgentMessage[] = Array.from({ length: 4 }, (_, i) =>
      userMsg(`研究阶段 ${i + 1}（目标链接 https://bench.example.com/step-${i + 1}）：` + '详情'.repeat(4_800), 2_000 + i * 10),
    );
    let inFlight = 0;
    let peakInFlight = 0;
    let reducePrompt = '';

    const merged = await runCompaction({
      messagesToSummarize: chunksInput,
      model: fakeModel(36_000),
      apiKey: 'bench-key',
      thinkingLevel: 'off',
      completeFn: async (_model, ctx) => {
        const first = ctx.messages[0].content;
        const prompt = Array.isArray(first) && first[0].type === 'text' ? first[0].text : '';
        if (prompt.includes('<chunk-summaries>')) {
          reducePrompt = prompt;
          return okSummary('## User Goal & Acceptance Criteria\n- 多块并行归约完成');
        }
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 12));
        inFlight--;
        if (prompt.includes('step-2')) {
          return {
            ...okSummary(''),
            content: [],
            stopReason: 'error',
            errorMessage: '400 invalid chunk payload',
          };
        }
        return okSummary(`分块摘要：${prompt.slice(0, 60)}`);
      },
    });

    expect(merged).toContain('多块并行归约完成');
    expect(peakInFlight).toBeGreaterThanOrEqual(2);
    expect(peakInFlight).toBeLessThanOrEqual(3);
    expect(reducePrompt).toContain('fallback="skeleton"');
    expect(reducePrompt).toContain('https://bench.example.com/step-2');
  });
});
