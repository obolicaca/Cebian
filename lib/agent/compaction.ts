// 上下文压缩（compaction）领域模块：切点计算、超大保留区救活、浏览器智能体 8 段摘要模板
// 与并发 Map-Reduce 归约（依赖 pi-ai 的模型注册表）。
// 摘要消息的类型增广与纯辅助在 compaction-summary.ts，供不需要 pi-ai 的消费者引用。
// 具体的「何时压缩 / 插入摘要 / 状态广播」编排在 session-manager。

import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  Models,
  SimpleStreamOptions,
  ToolResultMessage,
} from '@earendil-works/pi-ai';
import {
  contentText,
  createModels,
  createProvider,
  envApiKeyAuth,
  InMemoryCredentialStore,
} from '@earendil-works/pi-ai';
import { getApiProvider } from '@earendil-works/pi-ai/compat';
import type { AgentMessage, ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
  completeSimpleWithRetries,
  DEFAULT_COMPACTION_SETTINGS,
} from '@/lib/shims/pi-harness/compaction/compaction';
import {
  estimateContextTokens,
  estimateMessageTokens,
  estimateTextTokens,
} from '@/lib/agent/context-tokens';
import {
  getRetainedTail,
  isCompactionSummary,
  MAX_ARCHIVE_PATHS,
  type CompactionSummaryMessage,
} from '@/lib/agent/compaction-summary';
import { measurePrunableContext, shouldAutoMicroCompact } from '@/lib/agent/context-pruning';
import {
  extractDeterministicSkeleton,
  serializeForSummary,
  truncateHeadTail,
} from '@/lib/agent/compaction-serializer';
import { sanitizeAgentMessages } from '@/lib/agent/message-helpers';
import {
  resolveCompactionSettings,
  type CompactionMode,
  type CompactionSettings,
} from '@/lib/persistence/storage';

/**
 * 为摘要提示词与输出预留的 token。只用于限制**摘要本身**的长度（取其 0.8 倍作 maxTokens），
 * 与「何时触发压缩」无关——后者由用户可调的百分比阈值决定，见 {@link resolveCompactionBudget}。
 */
const SUMMARY_RESERVE_TOKENS = DEFAULT_COMPACTION_SETTINGS.reserveTokens;

// ─── 保留区预算（紧凑动态窗口） ───
//
// 压缩后保留约 10% 窗口（钳在 4K–24K，约最近 2–4 轮对话），避免大窗口模型压完还拖着
// 64K 臃肿保留区很快二次触发压缩；再配合单条超大工具输出溢出归档，确保压缩后释放 85%–95% 空间。

/** 保留区目标预算占模型窗口的比例。 */
const KEEP_RECENT_PERCENT = 10;
/** 下界：保证近期 1–2 轮关键对话不被压成空。 */
const MIN_KEEP_RECENT_TOKENS = 4_000;
/** 上界：避免大窗口模型每轮都拖着几十万 token 的保留区反复重发。 */
const MAX_KEEP_RECENT_TOKENS = 24_000;
/** 保留区相对触发点的占比上限，确保小窗口模型总能切下足够历史。 */
const KEEP_RECENT_TRIGGER_RATIO = 0.5;

/** 保留区内单条工具结果的默认上限（超出即触发头尾裁剪 + 归档原件）。 */
const RETAINED_TOOL_MAX_TOKENS = 8_000;
const RETAINED_TOOL_MIN_CAP_TOKENS = 1_500;
const RETAINED_TOOL_WINDOW_RATIO = 0.25;
const OVERSIZED_TOOL_PREFIX = '[Oversized toolResult trimmed:';
const ARCHIVE_PATH_SAMPLE = '/workspaces/00000000/.context-archive/tool-000.txt';

function isAlreadyOversizedTrimmed(text: string): boolean {
  return text.startsWith(OVERSIZED_TOOL_PREFIX);
}

/** 由用户设置 + 模型窗口换算出的本次压缩预算（token 绝对值）。 */
interface CompactionBudget {
  /** 用户设定的提醒 / 触发阈值。`Infinity` = 本会话不压缩（总开关关闭 / 窗口未知）。 */
  triggerTokens: number;
  /** 强制安全兜底阈值（`ask` 模式下达到此值自动兜底防 400）。`Infinity` = 不压缩。 */
  hardLimitTokens: number;
  /** 后台自动压缩实际生效的阈值：`auto` 模式取 `triggerTokens`，`ask` 模式取 `hardLimitTokens`。 */
  autoTriggerTokens: number;
  /** 压缩后保留区的目标 token 预算，切点据此从尾部回溯。始终是有限值。 */
  keepRecentTokens: number;
}

/**
 * 把「百分比设置 + 模型窗口」换算成本次压缩的 token 预算。
 *
 * 「压不压缩」的判据只在这里编码一次：总开关关闭、或模型没声明窗口（`contextWindow`
 * 非正）都返回 `Infinity`，调用方统一按「预算不可达就跳过」处理。
 */
function resolveCompactionBudget(
  settings: CompactionSettings,
  contextWindow: number,
): CompactionBudget {
  const resolved = resolveCompactionSettings(settings);
  const byWindow = Math.min(
    MAX_KEEP_RECENT_TOKENS,
    Math.max(MIN_KEEP_RECENT_TOKENS, Math.floor((contextWindow * KEEP_RECENT_PERCENT) / 100)),
  );
  if (!resolved.enabled || contextWindow <= 0) {
    return {
      triggerTokens: Number.POSITIVE_INFINITY,
      hardLimitTokens: Number.POSITIVE_INFINITY,
      autoTriggerTokens: Number.POSITIVE_INFINITY,
      keepRecentTokens: byWindow,
    };
  }
  const triggerTokens = Math.floor((contextWindow * resolved.thresholdPercent) / 100);
  const hardLimitTokens = Math.floor((contextWindow * resolved.hardLimitPercent) / 100);
  const autoTriggerTokens = resolved.mode === 'ask' ? hardLimitTokens : triggerTokens;
  return {
    triggerTokens,
    hardLimitTokens,
    autoTriggerTokens,
    keepRecentTokens: Math.min(byWindow, Math.floor(triggerTokens * KEEP_RECENT_TRIGGER_RATIO)),
  };
}

// ─── 切点计算（flat） ───

/**
 * 计算压缩切点：返回「保留区首条消息」的下标。该下标之前的全部消息将被一段摘要替代。
 *
 * **绝不在 toolResult 处切**，保证 toolCall 与其 toolResult 要么整组留在保留区、要么整组进摘要。
 * 优先级：user（turn-start）优先 → 轮内正常完成的 assistant 退而求其次 → 退取最后一个候选。
 */
function findCompactionCutPoint(
  messages: AgentMessage[],
  keepRecentTokens: number,
): number {
  const userIndices: number[] = [];
  const assistantIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'user') userIndices.push(i);
    else if (
      message.role === 'assistant' &&
      message.stopReason !== 'aborted' &&
      message.stopReason !== 'error'
    ) {
      assistantIndices.push(i);
    }
  }
  if (userIndices.length === 0 && assistantIndices.length === 0) return -1;

  let boundary = 0;
  let accumulated = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    accumulated += estimateMessageTokens(messages[i]);
    if (accumulated >= keepRecentTokens) {
      boundary = i;
      break;
    }
  }

  const firstAtOrAfter = (indices: number[]) => indices.find((idx) => idx >= boundary);
  const cut = firstAtOrAfter(userIndices) ?? firstAtOrAfter(assistantIndices);
  if (cut !== undefined) return cut;

  const lastUser = userIndices[userIndices.length - 1] ?? -1;
  const lastAssistant = assistantIndices[assistantIndices.length - 1] ?? -1;
  return Math.max(lastUser, lastAssistant);
}

// ─── 保留区超大工具输出救活（消除 stuck 死局） ───

function retainedToolTokenCap(contextWindow: number): number {
  if (contextWindow <= 0) return RETAINED_TOOL_MAX_TOKENS;
  return Math.max(
    RETAINED_TOOL_MIN_CAP_TOKENS,
    Math.min(RETAINED_TOOL_MAX_TOKENS, Math.floor(contextWindow * RETAINED_TOOL_WINDOW_RATIO)),
  );
}

function extractToolText(content: unknown): { text: string; imageCount: number } {
  if (typeof content === 'string') return { text: content, imageCount: 0 };
  if (!Array.isArray(content)) return { text: '', imageCount: 0 };
  const parts: string[] = [];
  let imageCount = 0;
  for (const block of content as Array<{ type?: string; text?: unknown } | null>) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'image') imageCount++;
  }
  return { text: parts.join('\n'), imageCount };
}

function buildTrimmedToolMessage(
  toolMsg: ToolResultMessage,
  text: string,
  imageCount: number,
  maxChars: number,
  archivePath: string | null,
): ToolResultMessage {
  const trimmed = truncateHeadTail(text, maxChars);
  const toolName = toolMsg.toolName || 'tool';
  const archivePart = archivePath
    ? ` · archived=${archivePath} (use fs_read_file to inspect full output)`
    : '';
  const imagePart = imageCount > 0 ? ` · ${imageCount} image(s) omitted` : '';
  const header = `${OVERSIZED_TOOL_PREFIX} ${toolName} · ${text.length} chars${imagePart}${archivePart}]`;
  return {
    ...toolMsg,
    content: [{ type: 'text', text: trimmed ? `${header}\n${trimmed}` : header }],
  };
}

/** 估算对保留区中超大工具结果执行头尾裁剪后的 token 总量（纯同步，供 `planCut` 判可行性）。 */
function estimateRescuedTailTokens(messages: readonly AgentMessage[], contextWindow: number): number {
  const cap = retainedToolTokenCap(contextWindow);
  const maxChars = Math.min(6_000, Math.max(1_200, Math.floor(cap * 0.9)));
  let total = 0;
  for (const msg of messages) {
    const tokens = estimateMessageTokens(msg);
    if (msg.role !== 'toolResult' || tokens <= cap) {
      total += tokens;
      continue;
    }
    const tr = msg as ToolResultMessage;
    const { text, imageCount } = extractToolText(tr.content);
    if (isAlreadyOversizedTrimmed(text)) {
      total += tokens;
      continue;
    }
    const trimmed = buildTrimmedToolMessage(
      tr,
      text,
      imageCount,
      maxChars,
      text.trim() ? ARCHIVE_PATH_SAMPLE : null,
    );
    total += Math.min(tokens, estimateMessageTokens(trimmed));
  }
  return total;
}

/**
 * 把保留区里单条超限的 `toolResult` 做头尾保真裁剪并将原件归档到会话 VFS。
 * 写盘前先验证净收益，中止时保留剩余原始消息确保输出数组长度不变。
 */
async function rescueOversizedRetainedTail(
  messages: readonly AgentMessage[],
  options: {
    contextWindow: number;
    archiveWriter?: (entry: {
      index: number;
      toolName: string;
      text: string;
      isError: boolean;
    }) => Promise<string | null>;
    signal?: AbortSignal;
  },
): Promise<{ messages: AgentMessage[]; rescuedCount: number; archivedPaths: string[] }> {
  const cap = retainedToolTokenCap(options.contextWindow);
  const maxChars = Math.min(6_000, Math.max(1_200, Math.floor(cap * 0.9)));
  const out: AgentMessage[] = [];
  const archivedPaths: string[] = [];
  let rescuedCount = 0;

  for (let i = 0; i < messages.length; i++) {
    if (options.signal?.aborted) {
      out.push(...messages.slice(i));
      break;
    }
    const msg = messages[i];
    const tokens = estimateMessageTokens(msg);
    if (msg.role !== 'toolResult' || tokens <= cap) {
      out.push(msg);
      continue;
    }
    const tr = msg as ToolResultMessage;
    const { text, imageCount } = extractToolText(tr.content);
    if (isAlreadyOversizedTrimmed(text)) {
      out.push(msg);
      continue;
    }

    const hasArchivableText = text.trim().length > 0;
    const predicted = buildTrimmedToolMessage(
      tr,
      text,
      imageCount,
      maxChars,
      hasArchivableText && options.archiveWriter ? ARCHIVE_PATH_SAMPLE : null,
    );
    if (estimateMessageTokens(predicted) >= tokens) {
      out.push(msg);
      continue;
    }

    let archivePath: string | null = null;
    if (hasArchivableText && options.archiveWriter) {
      if (options.signal?.aborted) {
        out.push(...messages.slice(i));
        break;
      }
      archivePath = await options.archiveWriter({
        index: i,
        toolName: tr.toolName || 'tool',
        text,
        isError: Boolean(tr.isError),
      });
      if (options.signal?.aborted) {
        out.push(...messages.slice(i));
        break;
      }
    }

    const trimmed = buildTrimmedToolMessage(tr, text, imageCount, maxChars, archivePath);
    if (estimateMessageTokens(trimmed) < tokens) {
      if (archivePath) archivedPaths.push(archivePath);
      out.push(trimmed);
      rescuedCount++;
    } else {
      out.push(msg);
    }
  }

  return { messages: out, rescuedCount, archivedPaths };
}

// ─── 压缩决策（纯函数） ───

/** 压缩策略：`full` 走完整摘要压缩，`light` 仅执行零成本工具输出瘦身。 */
type CompactionStrategy = 'full' | 'light';

/** 手动压缩规划选项。 */
interface ManualCompactionOptions {
  /** 用户显式发起（如 `/compact` 或点提醒卡片「立即压缩」）时放宽增益门槛，只要可切即允许压。 */
  explicit?: boolean;
}

/** {@link measureContextUsage} / {@link planCompaction} 的公共入参。 */
interface ContextInput {
  /** `agent.state.messages` 全量。 */
  messages: AgentMessage[];
  settings: CompactionSettings;
  contextWindow: number;
  systemPrompt?: string;
  tools?: unknown[];
  /** 本会话用户点「暂不压缩」时记录的估算 token；未增长越过步长前不再重复推荐提醒卡片。 */
  promptDismissedAtTokens?: number;
}

/**
 * 当前上下文占用快照，驱动输入框旁的占用指示与 80% 主动提醒卡片。
 */
export interface ContextUsage {
  /** 估算已用 token，与压缩判据用的是同一个数。 */
  tokens: number;
  /** 模型窗口；模型未声明时为 0，此时界面整个不渲染占用环。 */
  contextWindow: number;
  /** 触发 / 提醒压缩的 token 数；`null` = 不压缩（用户关掉了自动压缩，或窗口未知）。 */
  triggerTokens: number | null;
  /** 强制安全兜底的 token 数（`ask` 模式下达到此值自动兜底）；`null` = 不压缩。 */
  hardLimitTokens: number | null;
  /** 当前触发方式（`ask` 到达阈值主动提醒，`auto` 到达阈值静默压缩）。 */
  mode: CompactionMode;
  /** 当前活跃上下文中工具结果与历史图片的估算 token，用于在弹窗中拆解构成。 */
  toolTokens: number;
  /** 通过零成本微压缩预计可立即回收的旧工具输出与旧截图 token。 */
  reclaimableToolTokens: number;
  /** 现在手动压缩是否值得做（判据见 {@link planManualCompaction}），界面据此显示「立即压缩」。 */
  compactable: boolean;
  /** 当前是否应展示 80% 主动压缩提醒卡片（已结合 `mode === 'ask'` 与本会话暂缓状态）。 */
  promptRecommended: boolean;
}

/** 零成本轻量微压缩工作计划。 */
interface LightPrunePlan {
  messages: AgentMessage[];
  lastSummary: CompactionSummaryMessage | null;
  sinceLast: AgentMessage[];
  tokensBefore: number;
  reclaimableToolTokens: number;
}

/**
 * 一次压缩的工作计划。由 {@link planCompaction} 算出，轮首与轮内调用点共用。
 */
interface CompactionPlan {
  /** 整形后的完整消息序列，回写 state 时以它为准。 */
  messages: AgentMessage[];
  /** 上一条摘要（滚动合并的输入）；没有则 null。 */
  lastSummary: CompactionSummaryMessage | null;
  /** 待摘要区间：切点之前的全部消息。 */
  messagesToSummarize: AgentMessage[];
  /** 压缩后的保留区，挂到新摘要的 `retainedTail` 上。 */
  retainedTail: AgentMessage[];
  /** 压缩前的上下文估算，写进摘要消息的 `tokensBefore`。 */
  tokensBefore: number;
  /** 保留区是否存在需要溢出裁剪并归档原件的超大工具结果。 */
  needsTailRescue?: boolean;
  /** 重压等场景下须延续保留的既有归档路径（含目标摘要上已裁剪的工具原件与历史归档）。 */
  preservedArchivePaths?: string[];
}

/**
 * 保留区大到这个程度就认为压缩救不了场：压完的请求还要放下摘要本身、systemPrompt、
 * 工具 schema 和模型的输出预留。
 */
function hopelessRetainedTokens(contextWindow: number): number {
  return contextWindow - Math.min(SUMMARY_RESERVE_TOKENS, Math.floor(contextWindow * 0.2));
}

type CompactionDecision =
  | { kind: 'skip' }
  | { kind: 'compact'; plan: CompactionPlan }
  | { kind: 'stuck' };

/** 手动压缩的收益门槛：「被摘要部分 ÷ 保留区」至少为 1 才在占用小窗里显示「立即压缩」。 */
const MANUAL_COMPACTION_MIN_GAIN_RATIO = 1;

/** 量一次当前上下文占用（与 {@link planCompaction} 共用同一段折叠与估算）。 */
function measureContextUsage(params: ContextInput): ContextUsage {
  const resolved = resolveCompactionSettings(params.settings);
  const context = readContext(params);
  const triggerTokens = Number.isFinite(context.budget.triggerTokens)
    ? context.budget.triggerTokens
    : null;
  const hardLimitTokens = Number.isFinite(context.budget.hardLimitTokens)
    ? context.budget.hardLimitTokens
    : null;
  const breakdown = measurePrunableContext(context.sinceLast);
  const compactable = decideManualCompaction(context, params).kind === 'compact';
  const explicitCompactable = decideManualCompaction(context, params, { explicit: true }).kind === 'compact';
  const dismissStep = Math.max(4_000, Math.floor(Math.max(0, params.contextWindow) * 0.1));
  const dismissed =
    params.promptDismissedAtTokens !== undefined &&
    context.tokens < params.promptDismissedAtTokens + dismissStep;
  const promptRecommended =
    resolved.enabled &&
    resolved.mode === 'ask' &&
    triggerTokens !== null &&
    context.tokens >= triggerTokens &&
    explicitCompactable &&
    !dismissed;

  return {
    tokens: context.tokens,
    contextWindow: Math.max(0, params.contextWindow),
    triggerTokens,
    hardLimitTokens,
    mode: resolved.mode,
    toolTokens: breakdown.toolTokens,
    reclaimableToolTokens: breakdown.reclaimableToolTokens,
    compactable,
    promptRecommended,
  };
}

/** 折叠出「自上次摘要以来」的工作序列并估算占用。决策与占用指示的共同前半段。 */
function readContext(
  params: ContextInput,
  budget = resolveCompactionBudget(params.settings, params.contextWindow),
) {
  const messages = sanitizeAgentMessages(params.messages);

  let lastSummaryIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isCompactionSummary(messages[i])) {
      lastSummaryIdx = i;
      break;
    }
  }
  const lastSummary =
    lastSummaryIdx >= 0 ? (messages[lastSummaryIdx] as CompactionSummaryMessage) : null;
  const sinceLast = lastSummary
    ? [...getRetainedTail(lastSummary), ...messages.slice(lastSummaryIdx + 1)]
    : messages;

  const { tokens } = estimateContextTokens({
    messages: lastSummary ? [lastSummary, ...sinceLast] : messages,
    systemPrompt: params.systemPrompt,
    tools: params.tools,
  });
  return { budget, messages, lastSummary, sinceLast, tokens };
}

type FoldedContext = ReturnType<typeof readContext>;

/**
 * 切点 → 可行性判定 → 组出计划：自动与手动压缩共用的后半段。
 * 若保留区因单条超大工具结果超窗，先验证溢出裁剪能否救活——能救活则标 `needsTailRescue`
 * 并放行压缩，彻底消除大网页导致的 `stuck` 死局。
 */
function planCut(
  context: FoldedContext,
  keepRecentTokens: number,
  contextWindow: number,
): { plan: CompactionPlan; retainedTokens: number } | null {
  const { messages, lastSummary, sinceLast, tokens } = context;
  const cut = findCompactionCutPoint(sinceLast, keepRecentTokens);
  if (cut <= 0) return null;

  const retainedTail = sinceLast.slice(cut);
  const rawRetainedTokens = sumMessageTokens(retainedTail);
  const rescuedTokens = estimateRescuedTailTokens(retainedTail, contextWindow);
  const needsTailRescue = rescuedTokens < rawRetainedTokens;
  const effectiveRetainedTokens = needsTailRescue ? rescuedTokens : rawRetainedTokens;

  if (effectiveRetainedTokens >= hopelessRetainedTokens(contextWindow)) return null;

  return {
    plan: {
      messages,
      lastSummary,
      messagesToSummarize: sinceLast.slice(0, cut),
      retainedTail,
      tokensBefore: tokens,
      ...(needsTailRescue ? { needsTailRescue: true } : {}),
    },
    retainedTokens: effectiveRetainedTokens,
  };
}

function sumMessageTokens(messages: AgentMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

function reachesTokens(messages: AgentMessage[], target: number): boolean {
  let sum = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    sum += estimateMessageTokens(messages[i]);
    if (sum >= target) return true;
  }
  return sum >= target;
}

/** 判断当前上下文该不该自动压缩、压哪一段。纯函数、无副作用。 */
function planCompaction(params: ContextInput): CompactionDecision {
  const budget = resolveCompactionBudget(params.settings, params.contextWindow);
  if (!Number.isFinite(budget.autoTriggerTokens)) return { kind: 'skip' };
  const context = readContext(params, budget);
  if (context.tokens <= budget.autoTriggerTokens) return { kind: 'skip' };

  const cut = planCut(context, budget.keepRecentTokens, params.contextWindow);
  return cut ? { kind: 'compact', plan: cut.plan } : { kind: 'stuck' };
}

function decideManualCompaction(
  context: FoldedContext,
  params: ContextInput,
  options?: ManualCompactionOptions,
): CompactionDecision {
  if (params.contextWindow <= 0) return { kind: 'skip' };
  const { keepRecentTokens } = resolveCompactionBudget(
    { ...params.settings, enabled: true },
    params.contextWindow,
  );
  let cut = planCut(context, keepRecentTokens, params.contextWindow);
  if (!cut && options?.explicit) {
    // 显式 `/compact` 场景（尤其是大窗口下）：只要会话有多轮或多次回复，按当前会话体积
    // 的 35% 作为保留区切出较早历史，避免因总字数小于保留区上限而压不动。
    const totalTokens = sumMessageTokens(context.sinceLast);
    if (totalTokens > 0) {
      const compactKeep = Math.min(keepRecentTokens, Math.max(1, Math.floor(totalTokens * 0.35)));
      const fallback = planCut(context, compactKeep, params.contextWindow);
      if (fallback && fallback.plan.messagesToSummarize.length >= 2) {
        cut = fallback;
      }
    }
  }
  if (!cut) return { kind: 'skip' };
  if (options?.explicit) return { kind: 'compact', plan: cut.plan };
  const { plan, retainedTokens } = cut;
  const baseline = Math.max(retainedTokens, keepRecentTokens);
  if (!reachesTokens(plan.messagesToSummarize, baseline * MANUAL_COMPACTION_MIN_GAIN_RATIO)) {
    return { kind: 'skip' };
  }
  return { kind: 'compact', plan };
}

/**
 * 规划一次零成本轻量微压缩（`/prune` 或自动水线触发）。
 *
 * - `mode: 'manual'`：只要 `reclaimableToolTokens > 0` 即可执行；
 * - `mode: 'auto'`：受 `microCompaction` 开关、60% 水线与 ≥ 8%/2K 净收益门槛共同约束，保护 Prompt Cache。
 */
function planLightPrune(
  params: ContextInput,
  mode: 'manual' | 'auto',
): LightPrunePlan | null {
  const context = readContext(params);
  const breakdown = measurePrunableContext(context.sinceLast);
  if (breakdown.reclaimableToolTokens <= 0) return null;
  if (
    mode === 'auto' &&
    !shouldAutoMicroCompact({
      settings: params.settings,
      contextWindow: params.contextWindow,
      tokens: context.tokens,
      reclaimableToolTokens: breakdown.reclaimableToolTokens,
    })
  ) {
    return null;
  }
  return {
    messages: context.messages,
    lastSummary: context.lastSummary,
    sinceLast: context.sinceLast,
    tokensBefore: context.tokens,
    reclaimableToolTokens: breakdown.reclaimableToolTokens,
  };
}

/**
 * 判断现在手动压缩是否值得做、压哪一段（用户点「立即压缩」或输入 `/compact`）。
 */
function planManualCompaction(
  params: ContextInput,
  options?: ManualCompactionOptions,
): CompactionDecision {
  return decideManualCompaction(readContext(params), params, options);
}

/**
 * 针对指定下标的已有完整摘要，规划「用同一段原始历史带新重点重新压缩」：
 * - 仅允许对最新一条非轻量摘要执行（其后不能再有更新的压缩记录）；
 * - 若目标摘要本身是前一次补充重点重压的产物，自动回溯到最初执行历史切分的摘要，
 *   确保连续多次重压始终基于同一段原始历史，而非对压缩文本二次摘要；
 * - 新摘要沿用 append-only 尾部追加语义，并将原保留区与其后的全部消息一并保住。
 */
function planRecompaction(
  params: ContextInput,
  targetSummaryIndex: number,
): CompactionDecision {
  const messages = sanitizeAgentMessages(params.messages);
  if (targetSummaryIndex < 0 || targetSummaryIndex >= messages.length) {
    return { kind: 'skip' };
  }
  const target = messages[targetSummaryIndex];
  if (!isCompactionSummary(target) || target.strategy === 'light') {
    return { kind: 'skip' };
  }
  for (let i = targetSummaryIndex + 1; i < messages.length; i++) {
    if (isCompactionSummary(messages[i])) return { kind: 'skip' };
  }

  let originIdx = targetSummaryIndex;
  let originSummary = target;
  let prevSummary: CompactionSummaryMessage | null = null;
  let messagesToSummarize: AgentMessage[] = [];
  const walkedSummaries: CompactionSummaryMessage[] = [target];

  while (true) {
    let prevIdx = -1;
    for (let i = originIdx - 1; i >= 0; i--) {
      if (isCompactionSummary(messages[i])) {
        prevIdx = i;
        break;
      }
    }
    prevSummary = prevIdx >= 0 ? (messages[prevIdx] as CompactionSummaryMessage) : null;
    const beforeWindow = prevSummary
      ? [...getRetainedTail(prevSummary), ...messages.slice(prevIdx + 1, originIdx)]
      : messages.slice(0, originIdx);

    if (originSummary.retainedTail === undefined) {
      messagesToSummarize = beforeWindow;
      break;
    }
    const originRetainedLen = getRetainedTail(originSummary).length;
    const summarizeCount = beforeWindow.length - originRetainedLen;
    if (summarizeCount > 0) {
      messagesToSummarize = beforeWindow.slice(0, summarizeCount);
      break;
    }
    if (prevSummary && prevSummary.strategy !== 'light') {
      originIdx = prevIdx;
      originSummary = prevSummary;
      walkedSummaries.push(prevSummary);
      continue;
    }
    return { kind: 'skip' };
  }

  if (messagesToSummarize.length === 0) return { kind: 'skip' };

  const preservedArchivePaths = [
    ...new Set([
      ...(prevSummary?.archivePaths ?? []),
      ...walkedSummaries.reverse().flatMap((s) => s.archivePaths ?? []),
    ]),
  ];

  const afterTarget = messages.slice(targetSummaryIndex + 1);
  const retainedTail = [...getRetainedTail(target), ...afterTarget];
  const rawRetainedTokens = sumMessageTokens(retainedTail);
  const rescuedTokens =
    params.contextWindow > 0
      ? estimateRescuedTailTokens(retainedTail, params.contextWindow)
      : rawRetainedTokens;
  const needsTailRescue = rescuedTokens < rawRetainedTokens;
  const effectiveRetainedTokens = needsTailRescue ? rescuedTokens : rawRetainedTokens;
  if (params.contextWindow > 0 && effectiveRetainedTokens >= hopelessRetainedTokens(params.contextWindow)) {
    return { kind: 'skip' };
  }

  const currentTokens = estimateContextTokens({
    messages: [target, ...retainedTail],
    systemPrompt: params.systemPrompt,
    tools: params.tools,
  }).tokens;
  const tokensBefore = Math.max(originSummary.tokensBefore, target.tokensBefore, currentTokens);

  return {
    kind: 'compact',
    plan: {
      messages,
      lastSummary: prevSummary,
      messagesToSummarize,
      retainedTail,
      tokensBefore,
      ...(needsTailRescue ? { needsTailRescue: true } : {}),
      ...(preservedArchivePaths.length > 0 ? { preservedArchivePaths } : {}),
    },
  };
}

// ─── 浏览器智能体 8 段结构化摘要提示词（含不可变事实账本） ───

const SUMMARY_SYSTEM_PROMPT = `You are a high-precision context compaction engine for Cebian, a browser AI assistant.
Your task is to distill a conversation into a structured checkpoint summary so another LLM can seamlessly continue the work with zero loss of critical facts.

RULES:
- Do NOT continue the conversation or answer questions from the transcript.
- ONLY output the structured summary in the exact Markdown format requested.
- Preserve exact URLs, tab titles, VFS file paths, code identifiers, numbers, IDs, error messages, and user constraints verbatim. Never paraphrase away concrete values.
- Prefer concise bullet points over prose. Match the user's primary language for descriptions while keeping paths, URLs, code, and error strings verbatim.`;

const EIGHT_SECTION_SCHEMA = `## User Goal & Acceptance Criteria
- [Primary user goals and explicit success criteria]

## Hard Constraints & User Preferences
- [Immutable ledger: explicit user rules, style/language preferences, "do not do X" boundaries, or "(none)"]

## Web & Browser State Ledger
- [Immutable ledger: exact URLs, page/tab titles, extracted figures/tables/key facts, current browser state, or "(none)"]

## Files & Artifacts Ledger
- [Immutable ledger: exact VFS file paths created/edited/read, key symbols/line refs, generated deliverables, or "(none)"]

## Progress
### Done
- [x] [Completed actions/findings]

### In Progress
- [ ] [Ongoing work]

### Blocked
- [Current blockers or "(none)"]

## Key Decisions & Exact Values
- **[Decision / Fact]**: [Exact numbers, IDs, configs, verbatim error traces, and rationale]

## Next Steps
1. [Concrete ordered next actions]

## Archive Index
- [Paths to archived tool outputs / transcripts under .context-archive/ with one-line descriptions, or "(none)"]`;

const CREATE_SUMMARY_PROMPT = `Summarize the conversation inside <conversation> into a structured context checkpoint using this EXACT 8-section format:

${EIGHT_SECTION_SCHEMA}

Keep each section dense and factual. Never drop exact URLs, file paths, user negations, or verbatim error tails.`;

const UPDATE_SUMMARY_PROMPT = `Incorporate the NEW messages inside <conversation> into the existing checkpoint inside <previous-summary>.

MERGE RULES:
- Treat "Hard Constraints & User Preferences", "Web & Browser State Ledger", "Files & Artifacts Ledger", and "Archive Index" as IMMUTABLE LEDGERS: preserve all still-relevant entries verbatim and append new ones; never generalize or silently drop concrete URLs, paths, or user rules.
- Move completed items from "In Progress" to "Done" and refresh "Next Steps" for the current state.
- Preserve exact numbers, IDs, and verbatim error messages.

Use this EXACT 8-section format:

${EIGHT_SECTION_SCHEMA}`;

const MAP_CHUNK_PROMPT = `Extract all durable facts, progress, decisions, constraints, URLs, file paths, exact values, errors, and archive pointers from this conversation segment (<conversation>).
Output concise Markdown bullets grouped by the 8 checkpoint headings (omit empty sections only if completely absent, never drop exact URLs/paths/errors/user rules):

${EIGHT_SECTION_SCHEMA}`;

const REDUCE_CHUNKS_PROMPT = `Merge the ordered partial chunk summaries inside <chunk-summaries> (and <previous-summary> if provided) into ONE unified, deduplicated context checkpoint.

REDUCE RULES:
- Preserve chronological precedence when states evolved (newer progress supersedes older status, while keeping the full Done list).
- Preserve ALL unique entries in "Hard Constraints & User Preferences", "Web & Browser State Ledger", "Files & Artifacts Ledger", and "Archive Index" without silent loss.
- Deduplicate repeated findings and keep exact URLs, paths, numbers, and verbatim error tails.

Use this EXACT 8-section format:

${EIGHT_SECTION_SCHEMA}`;

// ─── 摘要生成与并发 Map-Reduce 分块 ───

/** 底层补全调用签名（默认走 `completeSimpleWithRetries`，单测可注入替身做并发与降级验证）。 */
type SummaryCompleteFn = (
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
) => Promise<AssistantMessage>;

/** {@link runCompaction} 的入参。 */
interface RunCompactionParams {
  /** 待摘要的历史消息（切点之前的全部消息）。 */
  messagesToSummarize: AgentMessage[];
  model: Model<Api>;
  apiKey: string;
  /** 上一段压缩摘要，用于滚动更新。 */
  previousSummary?: string;
  /** 用户指定的保留重点（如 `/compact 保留报错堆栈`），透传为摘要附加指令。 */
  focus?: string;
  /** 本次一并归档的 VFS 路径提示，写入摘要的 Archive Index 便于后续回查。 */
  archiveHints?: readonly string[];
  /** 为摘要提示词与输出预留的 token；默认 {@link SUMMARY_RESERVE_TOKENS}。 */
  reserveTokens?: number;
  signal?: AbortSignal;
  /** 摘要推理档位；默认 `'off'`（不继承主对话高思考档位，提速 3–5× 并避免思考挤占摘要正文）。 */
  thinkingLevel?: ThinkingLevel;
  /** 测试注入用补全函数；生产环境留空默认走 `completeSimpleWithRetries`。 */
  completeFn?: SummaryCompleteFn;
}

async function modelsForSummary(model: Model<Api>, apiKey: string): Promise<Models> {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(model.provider, async () => ({ type: 'api_key', key: apiKey }));

  const streams = getApiProvider(model.api);
  if (!streams) {
    throw new Error(`[compaction] no API implementation registered for "${model.api}"`);
  }

  const models = createModels({ credentials });
  models.setProvider(createProvider({
    id: model.provider,
    baseUrl: model.baseUrl,
    auth: { apiKey: envApiKeyAuth(model.provider, []) },
    models: [model],
    api: streams,
  }));
  return models;
}

// ─── 分块 ───

const SUMMARY_PROMPT_OVERHEAD_TOKENS = 1_200;
const SUMMARY_OUTPUT_RATIO = 0.8;
const MAX_SUMMARY_CHUNKS = 8;
const MIN_SUMMARY_CHUNK_TOKENS = 4_000;
/** 多块 Map 阶段的并发上限，平衡速度（3–4× 提速）与服务商限流。 */
const MAP_CONCURRENCY = 3;

function summaryChunkBudget(
  contextWindow: number,
  reserveTokens: number,
  previousSummary: string | undefined,
): number {
  if (contextWindow <= 0) return Number.POSITIVE_INFINITY;
  const rollingCeiling = Math.max(
    estimateTextTokens(previousSummary ?? ''),
    Math.floor(reserveTokens * SUMMARY_OUTPUT_RATIO),
  );
  const available =
    contextWindow - reserveTokens - SUMMARY_PROMPT_OVERHEAD_TOKENS - rollingCeiling;
  return available < MIN_SUMMARY_CHUNK_TOKENS ? Number.POSITIVE_INFINITY : available;
}

/** 一条消息经高保真摘要序列化器处理后实际占多少 token（不含被剥离的 thinking）。 */
function serializedTokens(message: AgentMessage): number {
  const text = serializeForSummary([message]);
  return text ? estimateTextTokens(text) + 1 : 0;
}

/**
 * 把待摘要区间切成若干块，每块序列化后的估算 token 不超过 `budgetTokens`，块内保持原顺序。
 * 块数超过 {@link MAX_SUMMARY_CHUNKS} 时保留最近的若干块。
 */
function splitForSummary(
  messages: AgentMessage[],
  budgetTokens: number,
): AgentMessage[][] {
  if (messages.length === 0) return [];
  const chunks: AgentMessage[][] = [];
  let current: AgentMessage[] = [];
  let accumulated = 0;
  for (const message of messages) {
    const tokens = serializedTokens(message);
    if (current.length > 0 && accumulated > 0 && accumulated + tokens > budgetTokens) {
      chunks.push(current);
      current = [];
      accumulated = 0;
    }
    current.push(message);
    accumulated += tokens;
  }
  if (current.length > 0) chunks.push(current);
  if (chunks.length <= MAX_SUMMARY_CHUNKS) return chunks;
  console.warn(
    `[compaction] history needs ${chunks.length} summary chunks, ` +
      `dropping the oldest ${chunks.length - MAX_SUMMARY_CHUNKS}`,
  );
  return chunks.slice(-MAX_SUMMARY_CHUNKS);
}

type CallOutcome =
  | { kind: 'ok'; summary: string }
  | { kind: 'failed' }
  | { kind: 'cancelled' };

function buildFocusAndArchiveSuffix(
  customInstructions: string | undefined,
  archiveHints: readonly string[] | undefined,
): string {
  const extra: string[] = [];
  if (customInstructions) {
    extra.push(`Additional user focus (MUST prioritize preserving these details):\n${customInstructions}`);
  }
  if (archiveHints && archiveHints.length > 0) {
    const list = [...new Set(archiveHints)].slice(-MAX_ARCHIVE_PATHS).map((p) => `- ${p}`).join('\n');
    extra.push(`Available workspace archive files to list under "## Archive Index":\n${list}`);
  }
  return extra.length > 0 ? `\n\n${extra.join('\n\n')}` : '';
}

/** 不可重试的确定性错误特征（400/401/403/鉴权/配额/上下文超窗），命中时立即失败避免空转重试。 */
const NON_RETRYABLE_ERROR_RE =
  /\b(400|401|403|invalid_api_key|authentication|unauthorized|forbidden|context_length|maximum context|bad request|insufficient_quota)\b/i;

/** 单次摘要 LLM 调用：临时网络/限流/空输出重试一次，确定性错误立即失败。 */
async function callSummaryModel(params: {
  complete: SummaryCompleteFn;
  model: Model<Api>;
  promptText: string;
  reserveTokens: number;
  signal: AbortSignal | undefined;
  thinkingLevel: ThinkingLevel | undefined;
}): Promise<CallOutcome> {
  const { complete, model, promptText, reserveTokens, signal, thinkingLevel } = params;
  const maxTokens = Math.min(
    Math.floor(SUMMARY_OUTPUT_RATIO * reserveTokens),
    model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY,
  );
  const context: Context = {
    systemPrompt: SUMMARY_SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: promptText }],
        timestamp: Date.now(),
      },
    ],
  };
  const options: SimpleStreamOptions =
    model.reasoning && thinkingLevel && thinkingLevel !== 'off'
      ? { maxTokens, signal, reasoning: thinkingLevel }
      : { maxTokens, signal };

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (signal?.aborted) return { kind: 'cancelled' };
    try {
      const response = await complete(model, context, options);
      if (response.stopReason === 'aborted' || signal?.aborted) {
        return { kind: 'cancelled' };
      }
      if (response.stopReason === 'error') {
        const msg = response.errorMessage || 'Unknown error';
        console.warn(`[compaction] summary call failed (attempt ${attempt}/2):`, msg);
        if (NON_RETRYABLE_ERROR_RE.test(msg)) return { kind: 'failed' };
        continue;
      }
      const text = contentText(response.content).trim();
      if (text) return { kind: 'ok', summary: text };
      console.warn(`[compaction] summary call returned empty text (attempt ${attempt}/2)`);
    } catch (err) {
      if (signal?.aborted) return { kind: 'cancelled' };
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[compaction] summary call threw (attempt ${attempt}/2):`, err);
      if (NON_RETRYABLE_ERROR_RE.test(msg)) return { kind: 'failed' };
    }
  }
  return { kind: 'failed' };
}

/** 按窗口预算对分块摘要做分层归约，确保每次 Reduce 请求的输入始终严格小于模型窗口。 */
async function reduceChunkSummaries(params: {
  entries: string[];
  previousSummary: string | undefined;
  focusSuffix: string;
  finalSuffix: string;
  complete: SummaryCompleteFn;
  model: Model<Api>;
  reserveTokens: number;
  signal: AbortSignal | undefined;
  thinkingLevel: ThinkingLevel | undefined;
}): Promise<string | null> {
  const {
    previousSummary,
    focusSuffix,
    finalSuffix,
    complete,
    model,
    reserveTokens,
    signal,
    thinkingLevel,
  } = params;
  const reduceBudget = summaryChunkBudget(model.contextWindow, reserveTokens, previousSummary);
  let current = params.entries;

  // 若所有块摘要拼在一起超过 Reduce 输入预算，先分批做中间归约，防止 Reduce 触发 400。
  while (
    current.length > 1 &&
    Number.isFinite(reduceBudget) &&
    estimateTextTokens(current.join('\n\n')) > reduceBudget
  ) {
    const groups: string[][] = [];
    let batch: string[] = [];
    let batchTokens = 0;
    for (const entry of current) {
      const clipped =
        estimateTextTokens(entry) > reduceBudget
          ? truncateHeadTail(entry, Math.max(1_000, Math.floor(reduceBudget * 0.8)))
          : entry;
      const t = estimateTextTokens(clipped) + 2;
      if (batch.length > 0 && batchTokens + t > reduceBudget) {
        groups.push(batch);
        batch = [];
        batchTokens = 0;
      }
      batch.push(clipped);
      batchTokens += t;
    }
    if (batch.length > 0) groups.push(batch);

    // 防护：无法再分组缩减时跳出交给最终 Reduce（单条已裁剪至预算内）
    if (groups.length >= current.length) {
      current = groups.flat();
      break;
    }

    const intermediate = await mapWithConcurrency(groups, MAP_CONCURRENCY, async (group) => {
      if (signal?.aborted) return { kind: 'cancelled' as const };
      const promptText = `<chunk-summaries>\n${group.join('\n\n')}\n</chunk-summaries>\n\n${REDUCE_CHUNKS_PROMPT}${focusSuffix}`;
      return callSummaryModel({
        complete,
        model,
        promptText,
        reserveTokens,
        signal,
        thinkingLevel,
      });
    });
    if (signal?.aborted || intermediate.some((o) => o.kind === 'cancelled')) return null;
    const nextEntries: string[] = [];
    for (let i = 0; i < intermediate.length; i++) {
      const outcome = intermediate[i];
      if (outcome.kind === 'ok') {
        nextEntries.push(`<chunk-summary index="${i + 1}">\n${outcome.summary}\n</chunk-summary>`);
      } else {
        return null;
      }
    }
    current = nextEntries;
  }

  const finalBlocks = Number.isFinite(reduceBudget) && estimateTextTokens(current.join('\n\n')) > reduceBudget
    ? current.map((e) => truncateHeadTail(e, Math.max(1_000, Math.floor((reduceBudget * 0.85) / Math.max(1, current.length)))))
    : current;
  const reduceParts = [`<chunk-summaries>\n${finalBlocks.join('\n\n')}\n</chunk-summaries>`];
  if (previousSummary) reduceParts.push(`<previous-summary>\n${previousSummary}\n</previous-summary>`);
  reduceParts.push(`${REDUCE_CHUNKS_PROMPT}${finalSuffix}`);

  const reduced = await callSummaryModel({
    complete,
    model,
    promptText: reduceParts.join('\n\n'),
    reserveTokens,
    signal,
    thinkingLevel,
  });
  return reduced.kind === 'ok' ? reduced.summary : null;
}

/** 限流并发执行工具，按输入下标保序收集结果。 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * 生成一段浏览器智能体 8 段结构化压缩摘要：
 * - 单块：直接走 1 次 CREATE / UPDATE 调用；
 * - 多块：并发 Map（限流 3 并发）独立提炼每块事实 + 单次 Reduce 合并，耗时降为 2 轮 RTT；
 *   单块重试仍失败时自动局部降级为确定性骨架提取，仅当所有块均失败或 Reduce 失败时返回 null；
 * - 默认关闭高思考档位（`thinkingLevel = 'off'`），显著提速并把输出预算全部留给摘要正文。
 */
async function runCompaction(params: RunCompactionParams): Promise<string | null> {
  const {
    messagesToSummarize,
    model,
    apiKey,
    previousSummary,
    focus,
    archiveHints,
    reserveTokens = SUMMARY_RESERVE_TOKENS,
    signal,
    thinkingLevel = 'off',
    completeFn,
  } = params;
  const customInstructions = focus?.trim() || undefined;
  const focusOnlySuffix = buildFocusAndArchiveSuffix(customInstructions, undefined);
  const finalSuffix = buildFocusAndArchiveSuffix(customInstructions, archiveHints);

  const chunks = splitForSummary(
    messagesToSummarize,
    summaryChunkBudget(model.contextWindow, reserveTokens, previousSummary),
  );
  if (chunks.length === 0) return null;

  let resolvedComplete: SummaryCompleteFn;
  if (completeFn) {
    resolvedComplete = completeFn;
  } else {
    const models = await modelsForSummary(model, apiKey);
    resolvedComplete = (m, ctx, opts) => completeSimpleWithRetries(models, m, ctx, opts);
  }

  // ── 路径 A：单块直出（95% 常态，1 次 RTT） ──
  if (chunks.length === 1) {
    const conversationText = serializeForSummary(chunks[0]);
    if (!conversationText.trim()) return previousSummary?.trim() ? previousSummary : null;
    const basePrompt = previousSummary ? UPDATE_SUMMARY_PROMPT : CREATE_SUMMARY_PROMPT;
    const promptParts = [`<conversation>\n${conversationText}\n</conversation>`];
    if (previousSummary) promptParts.push(`<previous-summary>\n${previousSummary}\n</previous-summary>`);
    promptParts.push(`${basePrompt}${finalSuffix}`);

    const outcome = await callSummaryModel({
      complete: resolvedComplete,
      model,
      promptText: promptParts.join('\n\n'),
      reserveTokens,
      signal,
      thinkingLevel,
    });
    return outcome.kind === 'ok' ? outcome.summary : null;
  }

  // ── 路径 B：多块并发 Map-Reduce + 单块骨架降级 ──
  // 按块数和窗口收敛单块 Map 输出预算，防止 8 块合并后撑爆 Reduce 窗口；归档清单只在最终 Reduce 注入一次。
  const reduceBudget = summaryChunkBudget(model.contextWindow, reserveTokens, previousSummary);
  const mapReserveTokens = Number.isFinite(reduceBudget)
    ? Math.min(reserveTokens, Math.max(2_000, Math.floor(reduceBudget / chunks.length)))
    : Math.min(reserveTokens, 4_096);

  const mapOutcomes = await mapWithConcurrency(chunks, MAP_CONCURRENCY, async (chunk) => {
    if (signal?.aborted) return { kind: 'cancelled' as const };
    const conversationText = serializeForSummary(chunk);
    if (!conversationText.trim()) return { kind: 'ok' as const, summary: '' };
    const promptText = `<conversation>\n${conversationText}\n</conversation>\n\n${MAP_CHUNK_PROMPT}${focusOnlySuffix}`;
    return callSummaryModel({
      complete: resolvedComplete,
      model,
      promptText,
      reserveTokens: mapReserveTokens,
      signal,
      thinkingLevel,
    });
  });

  if (signal?.aborted || mapOutcomes.some((o) => o.kind === 'cancelled')) return null;

  let succeededChunks = 0;
  const chunkSummaries: string[] = [];
  for (let i = 0; i < mapOutcomes.length; i++) {
    const outcome = mapOutcomes[i];
    if (outcome.kind === 'ok') {
      if (outcome.summary) {
        succeededChunks++;
        chunkSummaries.push(`<chunk-summary index="${i + 1}">\n${outcome.summary}\n</chunk-summary>`);
      }
    } else if (outcome.kind === 'failed') {
      // 单块失败局部降级为确定性骨架，不拖垮其余已成功提取的分块
      const skeleton = extractDeterministicSkeleton(chunks[i]);
      console.warn(`[compaction] chunk ${i + 1}/${chunks.length} failed, using deterministic skeleton`);
      chunkSummaries.push(`<chunk-summary index="${i + 1}" fallback="skeleton">\n${skeleton}\n</chunk-summary>`);
    }
  }

  // 所有块全部失败（通常是服务商不可用/凭证失效）→ 交回上层走兜底策略
  if (succeededChunks === 0 || chunkSummaries.length === 0) return null;

  return reduceChunkSummaries({
    entries: chunkSummaries,
    previousSummary,
    focusSuffix: focusOnlySuffix,
    finalSuffix,
    complete: resolvedComplete,
    model,
    reserveTokens,
    signal,
    thinkingLevel,
  });
}

// ─── Public API ───

export {
  findCompactionCutPoint,
  measureContextUsage,
  planCompaction,
  planLightPrune,
  planManualCompaction,
  planRecompaction,
  rescueOversizedRetainedTail,
  resolveCompactionBudget,
  runCompaction,
  splitForSummary,
  summaryChunkBudget,
};
export type {
  CompactionDecision,
  CompactionPlan,
  CompactionStrategy,
  LightPrunePlan,
  RunCompactionParams,
};
