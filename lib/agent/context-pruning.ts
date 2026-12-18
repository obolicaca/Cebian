// 零成本微压缩引擎（Observation Masking）：
// 在不调用大模型、耗时 < 5ms 的前提下，按水线折叠保护窗口外的旧大工具输出、过期截图与
// 同一只读阶段内被完全相同参数的新成功调用覆盖的重复读取；原文通过可选归档回调落盘到
// `.context-archive/`，供大模型按需回查。同时作为 UI 可回收估算与后台实际折叠的单一事实源。

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import { estimateMessageTokens, estimateTextTokens } from '@/lib/agent/context-tokens';
import { canonicalJson, extractToolTarget } from '@/lib/agent/compaction-serializer';
import { resolveCompactionSettings, type CompactionSettings } from '@/lib/persistence/storage';
import {
  TOOL_CHROME_API,
  TOOL_EXECUTE_JS,
  TOOL_FS_CREATE_FILE,
  TOOL_FS_CREATE_OFFICE,
  TOOL_FS_DELETE,
  TOOL_FS_EDIT_FILE,
  TOOL_FS_LIST,
  TOOL_FS_MKDIR,
  TOOL_FS_READ_FILE,
  TOOL_FS_RENAME,
  TOOL_FS_SAVE_URL,
  TOOL_FS_SEARCH,
  TOOL_INSPECT,
  TOOL_INTERACT,
  TOOL_PDF,
  TOOL_READ_PAGE,
  TOOL_RUN_CODE,
  TOOL_RUN_PYTHON,
  TOOL_RUN_SHELL,
  TOOL_RUN_SKILL,
  TOOL_TAB,
  TOOL_WEB_SEARCH,
} from '@/lib/tools/names';

/** 保护窗口上界：至多保护最近 2 个用户轮次且至多保护最近 6 条工具结果（两者取更紧的边界，
 *  确保多轮对话与单轮密集工具调用两类形态都能顺利回收较早的旧工具结果）。 */
const PRUNE_PROTECT_RECENT_TURNS = 2;
const PRUNE_PROTECT_RECENT_TOOLS = 6;
/** 超过此字符数或估算 token 门槛的旧工具文本输出才考虑折叠，避免为短结果增加占位开销。 */
const PRUNE_MIN_TEXT_CHARS = 600;
const PRUNE_MIN_RECLAIMABLE_TOKENS = 200;
/** 普通旧工具结果保留的头尾预览长度（字符）。 */
const NORMAL_HEAD_CHARS = 180;
const NORMAL_TAIL_CHARS = 120;
/** 报错工具结果高权重保护：保留较长尾部（错误类型 + 堆栈末尾），防止模型忘记踩过的坑。 */
const ERROR_HEAD_CHARS = 180;
const ERROR_TAIL_CHARS = 600;
/** 预览折叠的最小余量（避免仅省下几十字符却塞进更长的占位头）。 */
const PREVIEW_OMIT_MARGIN_CHARS = 40;
/** 自动水线微压缩的触发比例（占模型窗口）与最小净收益门槛，保护 Prompt Cache 不频繁抖动。 */
const AUTO_MICRO_COMPACT_WINDOW_RATIO = 0.6;
const AUTO_MICRO_COMPACT_MIN_SAVINGS_RATIO = 0.08;
const AUTO_MICRO_COMPACT_MIN_SAVINGS_TOKENS = 2_000;

/** 已折叠占位前缀（用于幂等守卫，防止同一条消息被二次折叠）。 */
const COMPACTED_RESULT_PREFIX = '[Compacted toolResult:';
const SUPERSEDED_RESULT_PREFIX = '[Superseded toolResult:';
const COMPACTED_IMAGE_PREFIX = '[Compacted image:';

/** 只读幂等工具集合：仅在完整参数签名完全一致且两次读取之间无写入/导航变更时才判为 superseded。 */
const READ_IDEMPOTENT_TOOLS = new Set<string>([
  TOOL_READ_PAGE,
  TOOL_FS_READ_FILE,
  TOOL_FS_LIST,
  TOOL_FS_SEARCH,
  TOOL_INSPECT,
  TOOL_WEB_SEARCH,
  TOOL_PDF,
]);

/** 会改变页面状态或工作区文件状态的工具：跨过这些调用的两次读取可能对应不同页面/不同版本，绝不互判重复。 */
const MUTATING_STATE_TOOLS = new Set<string>([
  TOOL_TAB,
  TOOL_INTERACT,
  TOOL_EXECUTE_JS,
  TOOL_CHROME_API,
  TOOL_FS_CREATE_FILE,
  TOOL_FS_CREATE_OFFICE,
  TOOL_FS_EDIT_FILE,
  TOOL_FS_MKDIR,
  TOOL_FS_RENAME,
  TOOL_FS_DELETE,
  TOOL_FS_SAVE_URL,
  TOOL_RUN_SKILL,
  TOOL_RUN_PYTHON,
  TOOL_RUN_CODE,
  TOOL_RUN_SHELL,
]);

interface ToolCallMeta {
  toolName: string;
  target?: string;
  /** 由全部参数键排序序列化生成的精确身份签名，防止局部读取（如不同行号/页码/模式）误碰撞。 */
  canonicalArgs: string;
}

interface ArchiveEntryRequest {
  index: number;
  toolName: string;
  target?: string;
  text: string;
  isError: boolean;
}

type ArchiveWriter = (entry: ArchiveEntryRequest) => Promise<string | null>;

interface PrunableSummary {
  /** 当前活跃上下文中所有 toolResult 消息的总估算 token。 */
  toolTokens: number;
  /** 执行微压缩后预计可净释放的 token。 */
  reclaimableToolTokens: number;
  /** 可折叠/去重的工具结果条数。 */
  prunableCount: number;
}

interface PruneResult {
  messages: AgentMessage[];
  prunedCount: number;
  supersededCount: number;
  strippedImageCount: number;
  archivedPaths: string[];
  tokensBefore: number;
  tokensAfter: number;
  savedTokens: number;
}

function isAlreadyPrunedText(text: string): boolean {
  return (
    text.startsWith(COMPACTED_RESULT_PREFIX) ||
    text.startsWith(SUPERSEDED_RESULT_PREFIX) ||
    text.startsWith(COMPACTED_IMAGE_PREFIX)
  );
}

/** 扫描序列中所有 assistant.toolCall，建立 toolCallId → 元数据索引。 */
function indexToolCalls(messages: readonly AgentMessage[]): Map<string, ToolCallMeta> {
  const index = new Map<string, ToolCallMeta>();
  for (const msg of messages) {
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block && typeof block === 'object' && block.type === 'toolCall') {
        let canonicalArgs = '{}';
        try {
          canonicalArgs = canonicalJson(block.arguments ?? {});
        } catch {
          canonicalArgs = '[unserializable]';
        }
        index.set(block.id, {
          toolName: block.name || 'tool',
          target: extractToolTarget(block.arguments),
          canonicalArgs,
        });
      }
    }
  }
  return index;
}

/**
 * 计算保护窗口起始下标：取「最近 2 轮起点」与「最近 6 条工具结果起点」中的较大下标
 * （即更紧的窗口），保证：
 * - 多轮对话下至多保护最近 2 轮内的工具结果；
 * - 单轮密集工具调用下至多保护最近 6 条工具结果。
 */
function computeProtectBoundary(messages: readonly AgentMessage[]): number {
  let recentTurns = 0;
  let turnProtectBoundary = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      recentTurns++;
      if (recentTurns >= PRUNE_PROTECT_RECENT_TURNS) {
        turnProtectBoundary = i;
        break;
      }
    }
  }
  let recentTools = 0;
  let toolProtectBoundary = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'toolResult') {
      recentTools++;
      if (recentTools >= PRUNE_PROTECT_RECENT_TOOLS) {
        toolProtectBoundary = i;
        break;
      }
    }
  }
  return Math.max(turnProtectBoundary, toolProtectBoundary);
}

/**
 * 找出「同只读工具 + 完全相同规范化参数」且中间未经过任何写入/页面变更工具的旧 toolResult 下标。
 *
 * 倒序扫描并在遇到任何会修改页面或文件的工具时清空 `latestOkByKey`，确保修改前后的两次
 * 相同参数读取绝不被误判为重复。
 */
function findSupersededIndices(
  messages: readonly AgentMessage[],
  callIndex: Map<string, ToolCallMeta>,
): Set<number> {
  const latestOkByKey = new Map<string, number>();
  const superseded = new Set<number>();

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'toolResult') continue;
    const toolMsg = msg as ToolResultMessage;
    const meta = callIndex.get(toolMsg.toolCallId);
    const toolName = meta?.toolName || toolMsg.toolName;
    if (!toolName) continue;
    if (MUTATING_STATE_TOOLS.has(toolName)) {
      latestOkByKey.clear();
      continue;
    }
    if (!READ_IDEMPOTENT_TOOLS.has(toolName) || !meta) continue;
    const key = `${toolName}::${meta.canonicalArgs}`;
    if (latestOkByKey.has(key)) {
      superseded.add(i);
    } else if (!toolMsg.isError) {
      latestOkByKey.set(key, i);
    }
  }
  return superseded;
}

function extractToolTextBlocks(content: unknown): {
  text: string;
  imageCount: number;
  alreadyPruned: boolean;
} {
  if (typeof content === 'string') {
    return { text: content, imageCount: 0, alreadyPruned: isAlreadyPrunedText(content) };
  }
  if (!Array.isArray(content)) {
    return { text: '', imageCount: 0, alreadyPruned: false };
  }
  const texts: string[] = [];
  let imageCount = 0;
  let allTextPruned = true;
  let sawText = false;
  for (const block of content as Array<{ type?: string; text?: unknown } | null>) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      sawText = true;
      texts.push(block.text);
      if (!isAlreadyPrunedText(block.text)) allTextPruned = false;
    } else if (block.type === 'image') {
      imageCount++;
    }
  }
  const text = texts.join('\n');
  const alreadyPruned = imageCount === 0 && sawText && allTextPruned;
  return { text, imageCount, alreadyPruned };
}

function buildCompactPreview(text: string, isError: boolean): string {
  const headChars = isError ? ERROR_HEAD_CHARS : NORMAL_HEAD_CHARS;
  const tailChars = isError ? ERROR_TAIL_CHARS : NORMAL_TAIL_CHARS;
  if (text.length <= headChars + tailChars + PREVIEW_OMIT_MARGIN_CHARS) return text;
  const head = text.slice(0, headChars).trimEnd();
  const tail = text.slice(-tailChars).trimStart();
  const omitted = text.length - headChars - tailChars;
  return `${head}\n[... ${omitted} chars omitted ...]\n${tail}`;
}

function canShrinkText(text: string, isError: boolean): boolean {
  const minPreviewBudget = (isError ? ERROR_HEAD_CHARS + ERROR_TAIL_CHARS : NORMAL_HEAD_CHARS + NORMAL_TAIL_CHARS) + PREVIEW_OMIT_MARGIN_CHARS;
  return (
    text.length > minPreviewBudget &&
    (text.length >= PRUNE_MIN_TEXT_CHARS || estimateTextTokens(text) >= PRUNE_MIN_RECLAIMABLE_TOKENS)
  );
}

function formatCompactedToolStub(params: {
  toolName: string;
  target?: string;
  chars: number;
  isError: boolean;
  archivePath?: string | null;
  preview: string;
  imageCount: number;
}): string {
  const targetPart = params.target ? `(${params.target})` : '';
  const statusPart = params.isError ? 'status=error' : 'status=ok';
  const imagePart = params.imageCount > 0 ? ` · ${params.imageCount} image(s) omitted` : '';
  const archivePart = params.archivePath
    ? ` · archived=${params.archivePath} (use fs_read_file to inspect full output)`
    : '';
  const header = `${COMPACTED_RESULT_PREFIX} ${params.toolName}${targetPart} · ${params.chars} chars · ${statusPart}${imagePart}${archivePart}]`;
  return params.preview ? `${header}\n${params.preview}` : header;
}

function formatSupersededStub(toolName: string, target?: string): string {
  const targetPart = target ? `(${target})` : '';
  return `${SUPERSEDED_RESULT_PREFIX} ${toolName}${targetPart} · superseded by a newer successful call later in this conversation]`;
}

/** 构造预测折叠占位并计算其 token 数，保证估算口径与实际折叠完全一致、避免写盘后才发现没省 token。 */
function previewFoldTokens(params: {
  toolName: string;
  target?: string;
  text: string;
  isError: boolean;
  imageCount: number;
  withArchiveHint: boolean;
}): { stub: string; tokens: number } {
  const shrinkText = canShrinkText(params.text, params.isError);
  const preview = shrinkText ? buildCompactPreview(params.text, params.isError) : params.text.trim();
  const stub = shrinkText
    ? formatCompactedToolStub({
        toolName: params.toolName,
        target: params.target,
        chars: params.text.length,
        isError: params.isError,
        archivePath: params.withArchiveHint ? '/workspaces/00000000/.context-archive/tool-000.txt' : null,
        preview,
        imageCount: params.imageCount,
      })
    : [
        `${COMPACTED_IMAGE_PREFIX} ${params.toolName}${params.target ? `(${params.target})` : ''} · ${params.imageCount} image(s) from earlier turn omitted]`,
        ...(preview ? [preview] : []),
      ].join('\n');
  return { stub, tokens: estimateTextTokens(stub) };
}

/**
 * 统计活跃上下文中工具结果的占用与微压缩可回收量（纯同步，零副作用）。
 * UI 占比显示、`/prune` 徽标与自动水线判定共用本函数，保证口径与实际折叠完全一致。
 */
function measurePrunableContext(messages: readonly AgentMessage[]): PrunableSummary {
  const callIndex = indexToolCalls(messages);
  const protectFrom = computeProtectBoundary(messages);
  const superseded = findSupersededIndices(messages, callIndex);

  let toolTokens = 0;
  let reclaimableToolTokens = 0;
  let prunableCount = 0;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== 'toolResult') continue;
    const tokens = estimateMessageTokens(msg);
    toolTokens += tokens;

    const toolMsg = msg as ToolResultMessage;
    const { text, imageCount, alreadyPruned } = extractToolTextBlocks(toolMsg.content);
    if (alreadyPruned) continue;

    const meta = callIndex.get(toolMsg.toolCallId);
    const toolName = meta?.toolName || toolMsg.toolName || 'tool';
    const target = meta?.target;

    if (superseded.has(i)) {
      const stubTokens = estimateTextTokens(formatSupersededStub(toolName, target));
      if (stubTokens < tokens) {
        reclaimableToolTokens += tokens - stubTokens;
        prunableCount++;
        continue;
      }
    }

    if (i >= protectFrom) continue;

    const shrinkText = canShrinkText(text, Boolean(toolMsg.isError));
    if (imageCount > 0 || shrinkText) {
      const predicted = previewFoldTokens({
        toolName,
        target,
        text,
        isError: Boolean(toolMsg.isError),
        imageCount,
        withArchiveHint: shrinkText,
      });
      if (predicted.tokens < tokens) {
        reclaimableToolTokens += tokens - predicted.tokens;
        prunableCount++;
      }
    }
  }

  return { toolTokens, reclaimableToolTokens, prunableCount };
}

/**
 * 判定当前是否应自动触发水线阶梯微压缩。
 *
 * 仅在同时满足「达到 60% 水线」且「净可回收量 ≥ 窗口 8%（或 2K）」时触发一次：
 * 既能赶在 80% 之前拦截大部分旧网页/截图膨胀，又不会每轮微调破坏 Prompt Cache。
 */
function shouldAutoMicroCompact(params: {
  settings: CompactionSettings;
  contextWindow: number;
  tokens: number;
  reclaimableToolTokens: number;
}): boolean {
  const resolved = resolveCompactionSettings(params.settings);
  if (!resolved.enabled || !resolved.microCompaction || params.contextWindow <= 0) return false;
  const watermark = Math.floor(params.contextWindow * AUTO_MICRO_COMPACT_WINDOW_RATIO);
  if (params.tokens < watermark) return false;
  const minSavings = Math.max(
    AUTO_MICRO_COMPACT_MIN_SAVINGS_TOKENS,
    Math.floor(params.contextWindow * AUTO_MICRO_COMPACT_MIN_SAVINGS_RATIO),
  );
  return params.reclaimableToolTokens >= minSavings;
}

/**
 * 执行零成本微压缩：返回折叠后的新消息序列（不修改原数组）。
 *
 * - 重复覆盖的只读旧结果（同参数且期间无写入/导航）：替换为紧凑 superseded 占位；
 * - 保护窗口外的旧截图：剥离 base64 图片块并保留语义占位；
 * - 保护窗口外的旧大文本：先确认折叠确实能减少 token，再经 `archiveWriter` 落盘原件，
 *   避免产生孤儿归档文件。支持 `signal` 随时中止。
 */
async function pruneOldToolResults(
  messages: readonly AgentMessage[],
  options?: { archiveWriter?: ArchiveWriter; signal?: AbortSignal },
): Promise<PruneResult> {
  const callIndex = indexToolCalls(messages);
  const protectFrom = computeProtectBoundary(messages);
  const superseded = findSupersededIndices(messages, callIndex);

  const out: AgentMessage[] = [];
  const archivedPaths: string[] = [];
  let prunedCount = 0;
  let supersededCount = 0;
  let strippedImageCount = 0;
  let tokensBefore = 0;
  let tokensAfter = 0;

  for (let i = 0; i < messages.length; i++) {
    if (options?.signal?.aborted) {
      out.push(...messages.slice(i));
      for (let j = i; j < messages.length; j++) {
        const t = estimateMessageTokens(messages[j]);
        tokensBefore += t;
        tokensAfter += t;
      }
      break;
    }
    const msg = messages[i];
    const msgTokens = estimateMessageTokens(msg);
    tokensBefore += msgTokens;

    if (msg.role !== 'toolResult') {
      out.push(msg);
      tokensAfter += msgTokens;
      continue;
    }

    const toolMsg = msg as ToolResultMessage;
    const { text, imageCount, alreadyPruned } = extractToolTextBlocks(toolMsg.content);
    if (alreadyPruned) {
      out.push(msg);
      tokensAfter += msgTokens;
      continue;
    }

    const meta = callIndex.get(toolMsg.toolCallId);
    const toolName = meta?.toolName || toolMsg.toolName || 'tool';
    const target = meta?.target;

    // 1. 同只读参数已有更新成功调用（且期间无状态变更）→ 直接折成 superseded
    if (superseded.has(i)) {
      const stub = formatSupersededStub(toolName, target);
      const nextMsg: ToolResultMessage = {
        ...toolMsg,
        content: [{ type: 'text', text: stub }],
      };
      const nextTokens = estimateMessageTokens(nextMsg);
      if (nextTokens < msgTokens) {
        out.push(nextMsg);
        tokensAfter += nextTokens;
        prunedCount++;
        supersededCount++;
        strippedImageCount += imageCount;
        continue;
      }
    }

    // 2. 保护窗口外的大文本工具输出或旧截图 → 先验证确有净收益，再落盘原件并替换占位
    const shrinkText = canShrinkText(text, Boolean(toolMsg.isError));
    if (i < protectFrom && (imageCount > 0 || shrinkText)) {
      const predicted = previewFoldTokens({
        toolName,
        target,
        text,
        isError: Boolean(toolMsg.isError),
        imageCount,
        withArchiveHint: Boolean(shrinkText && options?.archiveWriter),
      });
      if (predicted.tokens < msgTokens) {
        let archivePath: string | null = null;
        if (shrinkText && options?.archiveWriter) {
          if (options.signal?.aborted) {
            out.push(...messages.slice(i));
            tokensAfter += msgTokens;
            for (let j = i + 1; j < messages.length; j++) {
              const t = estimateMessageTokens(messages[j]);
              tokensBefore += t;
              tokensAfter += t;
            }
            break;
          }
          archivePath = await options.archiveWriter({
            index: i,
            toolName,
            target,
            text,
            isError: Boolean(toolMsg.isError),
          });
          if (options.signal?.aborted) {
            out.push(...messages.slice(i));
            tokensAfter += msgTokens;
            for (let j = i + 1; j < messages.length; j++) {
              const t = estimateMessageTokens(messages[j]);
              tokensBefore += t;
              tokensAfter += t;
            }
            break;
          }
        }

        const preview = shrinkText
          ? buildCompactPreview(text, Boolean(toolMsg.isError))
          : text.trim();
        const stub = shrinkText
          ? formatCompactedToolStub({
              toolName,
              target,
              chars: text.length,
              isError: Boolean(toolMsg.isError),
              archivePath,
              preview,
              imageCount,
            })
          : [
              `${COMPACTED_IMAGE_PREFIX} ${toolName}${target ? `(${target})` : ''} · ${imageCount} image(s) from earlier turn omitted]`,
              ...(preview ? [preview] : []),
            ].join('\n');

        const nextMsg: ToolResultMessage = {
          ...toolMsg,
          content: [{ type: 'text', text: stub }],
        };
        const nextTokens = estimateMessageTokens(nextMsg);
        if (nextTokens < msgTokens) {
          if (archivePath) archivedPaths.push(archivePath);
          out.push(nextMsg);
          tokensAfter += nextTokens;
          prunedCount++;
          strippedImageCount += imageCount;
          continue;
        }
      }
    }

    out.push(msg);
    tokensAfter += msgTokens;
  }

  return {
    messages: out,
    prunedCount,
    supersededCount,
    strippedImageCount,
    archivedPaths,
    tokensBefore,
    tokensAfter,
    savedTokens: Math.max(0, tokensBefore - tokensAfter),
  };
}

// ─── Public API ───

export {
  measurePrunableContext,
  pruneOldToolResults,
  shouldAutoMicroCompact,
};
