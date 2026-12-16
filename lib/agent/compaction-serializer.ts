// 浏览器智能体专属高保真摘要序列化器与确定性骨架降级提取器：
// 1. 工具输出按「头部 40% + 尾部 60%」保真截取（默认上限 3000 字符），避免切掉末尾报错堆栈与结论；
// 2. 显式关联工具名、关键参数（URL/路径/查询词/Tab）与 status=ok|error，图片保留语义占位；
// 3. 默认剥离历史冗余 `[Assistant thinking]` 思考过程，把摘要输入预算集中在有效对话与工具动作上；
// 4. 仅在同工具且完整规范化参数一致时折叠已解决的早期失败重试，绝不误伤无关报错；
// 5. 提供确定性骨架提取（多块摘要单块超时失败时局部降级，避免整次压缩全盘丢历史）与无损归档转录。

import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { convertToLlm } from '@/lib/shims/pi-harness/messages';

/** 单条工具结果在摘要输入中的最大保留字符数（头 40% + 尾 60%）。 */
const SUMMARY_TOOL_MAX_CHARS = 3_000;
const HEAD_RATIO = 0.4;
/** 被后续成功调用解决的旧报错工具结果只留简短尾部，节省摘要预算。 */
const RESOLVED_RETRY_TAIL_CHARS = 320;
/** 单个工具参数值序列化预览上限。 */
const MAX_ARG_VALUE_CHARS = 180;

interface ToolCallIndexEntry {
  toolName: string;
  target?: string;
  /** 全部参数键排序序列化后的规范签名，用于精确匹配同参数重试。 */
  canonicalArgs: string;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'undefined';
  } catch {
    return '[unserializable]';
  }
}

/** 递归按 key 排序序列化参数，用于精确判断两次工具调用的参数是否完全等价。 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined';
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

/** 从 toolCall 参数对象里挑出最具辨识度的展示目标描述（仅用于可读性，不作去重键）。 */
function extractToolTarget(args: unknown, maxLen = 96): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const record = args as Record<string, unknown>;
  const keys = ['url', 'path', 'filePath', 'file_path', 'query', 'q', 'pattern', 'selector', 'command', 'tabId'];
  for (const key of keys) {
    const val = record[key];
    if (typeof val === 'string' && val.trim()) {
      const compact = val.replace(/\s+/g, ' ').trim();
      const clipped = compact.length > maxLen ? `${compact.slice(0, maxLen - 3)}...` : compact;
      return `${key}="${clipped}"`;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return `${key}=${val}`;
    }
  }
  return undefined;
}

/** 头 40% + 尾 60% 保真截断：兼顾开头结构与末尾报错堆栈/结论。 */
function truncateHeadTail(text: string, maxChars = SUMMARY_TOOL_MAX_CHARS): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * HEAD_RATIO);
  const tailChars = maxChars - headChars;
  const omitted = text.length - headChars - tailChars;
  const head = headChars > 0 ? text.slice(0, headChars).trimEnd() : '';
  const tail = tailChars > 0 ? text.slice(-tailChars).trimStart() : '';
  return `${head}\n\n[... ${omitted} characters omitted ...]\n\n${tail}`;
}

function extractBlocks(content: unknown): { text: string; imageMimes: string[] } {
  if (typeof content === 'string') return { text: content, imageMimes: [] };
  if (!Array.isArray(content)) return { text: '', imageMimes: [] };
  const texts: string[] = [];
  const imageMimes: string[] = [];
  for (const block of content as Array<{ type?: string; text?: unknown; mimeType?: unknown } | null>) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    } else if (block.type === 'image') {
      imageMimes.push(typeof block.mimeType === 'string' && block.mimeType ? block.mimeType : 'image');
    }
  }
  return { text: texts.join('\n'), imageMimes };
}

function formatToolCallArgs(rawArgs: unknown): string {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return Object.entries(rawArgs as Record<string, unknown>)
      .map(([k, v]) => {
        const raw = safeJson(v);
        const clipped = raw.length > MAX_ARG_VALUE_CHARS
          ? `${raw.slice(0, MAX_ARG_VALUE_CHARS - 3)}...`
          : raw;
        return `${k}=${clipped}`;
      })
      .join(', ');
  }
  const raw = typeof rawArgs === 'string' ? rawArgs : safeJson(rawArgs);
  return raw.length > MAX_ARG_VALUE_CHARS ? `${raw.slice(0, MAX_ARG_VALUE_CHARS - 3)}...` : raw;
}

function indexCalls(messages: readonly AgentMessage[]): Map<string, ToolCallIndexEntry> {
  const index = new Map<string, ToolCallIndexEntry>();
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
          target: extractToolTarget(block.arguments, 100),
          canonicalArgs,
        });
      }
    }
  }
  return index;
}

/**
 * 找出「同工具 + 完整规范化参数完全一致」报错后被更晚一次成功调用解决的早期失败 toolResult 下标。
 * 绝不退化成裸 `toolName`，防止不同脚本或不同操作的未解决报错被误标为已解决。
 */
function findResolvedRetryErrors(
  messages: readonly AgentMessage[],
  callIndex: Map<string, ToolCallIndexEntry>,
): Set<number> {
  const succeededLater = new Set<string>();
  const resolvedErrors = new Set<number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'toolResult') continue;
    const tr = msg as ToolResultMessage;
    const meta = callIndex.get(tr.toolCallId);
    if (!meta || meta.canonicalArgs === '{}' || meta.canonicalArgs === '[unserializable]') continue;
    const key = `${meta.toolName}::${meta.canonicalArgs}`;
    if (!tr.isError) {
      succeededLater.add(key);
    } else if (succeededLater.has(key)) {
      resolvedErrors.add(i);
    }
  }
  return resolvedErrors;
}

/**
 * 把一段待摘要消息序列化为高保真纯文本（供摘要模型消费，同时作为分块体积测量的唯一口径）。
 *
 * 与通用序列化器的关键差异：
 * - 剥离历史 `[Assistant thinking]`，避免废思考挤占摘要输入预算；
 * - 工具结果按头 40% + 尾 60% 截断，并附带工具名、关键目标与 `status=ok|error`；
 * - 图片块输出 `[Image: mimeType]` 语义占位而非丢失为空串；
 * - 已解决的同参数失败重试标注 `(earlier failed attempt, later resolved)` 并压缩噪音。
 */
function serializeForSummary(messages: readonly AgentMessage[]): string {
  const llmMessages = convertToLlm(messages as AgentMessage[]);
  const callIndex = indexCalls(messages);
  const resolvedRetries = findResolvedRetryErrors(llmMessages as AgentMessage[], callIndex);
  const parts: string[] = [];

  for (let i = 0; i < llmMessages.length; i++) {
    const msg = llmMessages[i];
    if (msg.role === 'user') {
      const { text, imageMimes } = extractBlocks(msg.content);
      const segments: string[] = [];
      if (text.trim()) segments.push(text.trim());
      if (imageMimes.length > 0) {
        segments.push(`[Attached images: ${imageMimes.join(', ')}]`);
      }
      if (segments.length > 0) parts.push(`[User]: ${segments.join('\n')}`);
    } else if (msg.role === 'assistant') {
      const assistant = msg as AssistantMessage;
      if (!Array.isArray(assistant.content)) continue;
      const textParts: string[] = [];
      const toolCalls: string[] = [];
      for (const block of assistant.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          textParts.push(block.text.trim());
        } else if (block.type === 'toolCall') {
          toolCalls.push(`${block.name || 'tool'}(${formatToolCallArgs(block.arguments)})`);
        }
        // thinking 块有意剥离：中间推翻的思考过程不进入摘要输入
      }
      if (textParts.length > 0) parts.push(`[Assistant]: ${textParts.join('\n')}`);
      if (toolCalls.length > 0) parts.push(`[Assistant tool calls]: ${toolCalls.join('; ')}`);
    } else if (msg.role === 'toolResult') {
      const tr = msg as ToolResultMessage;
      const meta = callIndex.get(tr.toolCallId);
      const toolName = meta?.toolName || tr.toolName || 'tool';
      const targetPart = meta?.target ? `(${meta.target})` : '';
      const statusPart = tr.isError ? 'status=error' : 'status=ok';
      const { text, imageMimes } = extractBlocks(tr.content);
      const imageNote = imageMimes.length > 0 ? `[Image output: ${imageMimes.join(', ')}]` : '';

      if (resolvedRetries.has(i)) {
        const tail = text.length > RESOLVED_RETRY_TAIL_CHARS
          ? `...${text.slice(-RESOLVED_RETRY_TAIL_CHARS).trimStart()}`
          : text.trim();
        parts.push(
          `[Tool result · ${toolName}${targetPart} · ${statusPart} · earlier failed attempt, later resolved]: ${tail || imageNote || '(empty)'}`,
        );
        continue;
      }

      const bodyParts: string[] = [];
      if (imageNote) bodyParts.push(imageNote);
      if (text.trim()) bodyParts.push(truncateHeadTail(text.trim(), SUMMARY_TOOL_MAX_CHARS));
      if (bodyParts.length > 0) {
        parts.push(`[Tool result · ${toolName}${targetPart} · ${statusPart}]: ${bodyParts.join('\n')}`);
      } else if (tr.isError) {
        parts.push(`[Tool result · ${toolName}${targetPart} · ${statusPart}]: (empty)`);
      }
    }
  }

  return parts.join('\n\n');
}

/**
 * 生成写入 `.context-archive/history-*.md` 的可读完整转录（不丢弃工具结果原文，供按需回查）。
 * 若区间内没有任何可归档内容返回空串，避免写入只有标题的空文件。
 */
function serializeForArchive(messages: readonly AgentMessage[]): string {
  const llmMessages = convertToLlm(messages as AgentMessage[]);
  const callIndex = indexCalls(messages);
  const sections: string[] = ['# Archived Conversation Segment'];

  for (let i = 0; i < llmMessages.length; i++) {
    const msg = llmMessages[i];
    if (msg.role === 'user') {
      const { text, imageMimes } = extractBlocks(msg.content);
      const lines = [text.trim(), ...(imageMimes.length ? [`[Images: ${imageMimes.join(', ')}]`] : [])].filter(Boolean);
      if (lines.length) sections.push(`## User (#${i + 1})\n\n${lines.join('\n')}`);
    } else if (msg.role === 'assistant') {
      const assistant = msg as AssistantMessage;
      if (!Array.isArray(assistant.content)) continue;
      const lines: string[] = [];
      for (const block of assistant.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          lines.push(block.text.trim());
        } else if (block.type === 'toolCall') {
          lines.push(`- Tool call: \`${block.name || 'tool'}(${safeJson(block.arguments)})\``);
        }
      }
      if (lines.length) sections.push(`## Assistant (#${i + 1})\n\n${lines.join('\n')}`);
    } else if (msg.role === 'toolResult') {
      const tr = msg as ToolResultMessage;
      const meta = callIndex.get(tr.toolCallId);
      const toolName = meta?.toolName || tr.toolName || 'tool';
      const targetPart = meta?.target ? ` (${meta.target})` : '';
      const { text, imageMimes } = extractBlocks(tr.content);
      const body = [
        ...(imageMimes.length ? [`[Image output: ${imageMimes.join(', ')}]`] : []),
        text.trim(),
      ].filter(Boolean).join('\n');
      sections.push(`### Tool Result: ${toolName}${targetPart} [${tr.isError ? 'error' : 'ok'}]\n\n${body || '(empty)'}`);
    }
  }

  return sections.length > 1 ? sections.join('\n\n') : '';
}

/**
 * 确定性骨架降级提取器：多块摘要中个别分块因超时/限流重试失败时，用纯本地规则抽取
 * 该块的用户诉求、访问过的 URL/文件路径/工具调用、图片占位、关键报错尾与最后一条助手结论，
 * 避免单块失败拖垮整次压缩并导致历史被粗暴丢弃。
 */
function extractDeterministicSkeleton(messages: readonly AgentMessage[]): string {
  const llmMessages = convertToLlm(messages as AgentMessage[]);
  const callIndex = indexCalls(messages);
  const userPoints: string[] = [];
  const toolsAndTargets = new Set<string>();
  const errors: string[] = [];
  let imageCount = 0;
  let lastAssistant = '';

  for (const msg of llmMessages) {
    if (msg.role === 'user') {
      const { text, imageMimes } = extractBlocks(msg.content);
      imageCount += imageMimes.length;
      const clean = text.replace(/\s+/g, ' ').trim();
      if (clean) userPoints.push(clean.length > 240 ? `${clean.slice(0, 237)}...` : clean);
    } else if (msg.role === 'assistant') {
      const assistant = msg as AssistantMessage;
      if (!Array.isArray(assistant.content)) continue;
      for (const block of assistant.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          const clean = block.text.replace(/\s+/g, ' ').trim();
          lastAssistant = clean.length > 360 ? `${clean.slice(0, 357)}...` : clean;
        } else if (block.type === 'toolCall') {
          const name = block.name || 'tool';
          const target = extractToolTarget(block.arguments, 100);
          toolsAndTargets.add(target ? `${name}(${target})` : name);
        }
      }
    } else if (msg.role === 'toolResult') {
      const tr = msg as ToolResultMessage;
      const { text, imageMimes } = extractBlocks(tr.content);
      imageCount += imageMimes.length;
      if (tr.isError) {
        const meta = callIndex.get(tr.toolCallId);
        const toolName = meta?.toolName || tr.toolName || 'tool';
        const tail = text.replace(/\s+/g, ' ').trim().slice(-200);
        errors.push(`${toolName}: ${tail || '(empty error)'}`);
      }
    }
  }

  const lines: string[] = ['[Deterministic fallback extract — LLM summary call failed for this chunk]'];
  if (userPoints.length > 0) {
    lines.push('### User Requests', ...userPoints.slice(0, 8).map((p) => `- ${p}`));
  }
  if (toolsAndTargets.size > 0) {
    lines.push('### Accessed URLs, Files & Tools', ...[...toolsAndTargets].slice(0, 16).map((u) => `- ${u}`));
  }
  if (imageCount > 0) {
    lines.push(`### Media`, `- ${imageCount} image(s) referenced in this segment`);
  }
  if (errors.length > 0) {
    lines.push('### Errors Encountered', ...errors.slice(-5).map((e) => `- ${e}`));
  }
  if (lastAssistant) {
    lines.push('### Latest Assistant Output', lastAssistant);
  }
  return lines.join('\n');
}

// ─── Public API ───

export {
  canonicalJson,
  extractDeterministicSkeleton,
  extractToolTarget,
  serializeForArchive,
  serializeForSummary,
  truncateHeadTail,
};
