import type {
  Message,
  AssistantMessage,
  ToolResultMessage,
  TextContent,
  ThinkingContent,
  ToolCall,
  ImageContent,
} from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { unescapeXml } from '@/lib/utils';
import { SLASH_PROMPT_ONLY_REQUEST } from '@/lib/ai-config/slash-prompt';
import { SELECTED_SKILLS_ONLY_REQUEST } from '@/lib/ai-config/selected-skills';
import { readComposerDisplay, stripComposerDisplay, wrapComposerDisplay, type ComposerDisplay } from '@/lib/agent/composer-display';
import { USER_REQUEST_CLOSE, USER_REQUEST_OPEN, wrapUserRequest } from '@/lib/agent/prompt-envelope';
import type { NetworkCaptureState } from '@/lib/recorder/network-types';
import type { ElementAttachment } from './attachments';
import { isFolderRelativePath, type FolderOfficeMetadata } from './folder-attachment';

// ─── Parsed attachment metadata for UI display ───

export interface ParsedUserAttachments {
  images: { data: string; mimeType: string }[];
  elements: ElementAttachment[];
  files: { name: string; type: string; content?: string }[];
  recordings: ParsedRecording[];
}

/** 用户消息里一个 `<recording>` 的元数据（从信封属性解析）。 */
export interface ParsedRecording {
  name: string;
  eventCount: number;
  durationMs: number;
  truncated: boolean;
  json: string;
  /** 带上的网络请求条数；没开网络录制的录制（含旧消息）没有。 */
  networkCount?: number;
  filteredCount?: number;
  /** 网络录制没有正常进行时的状态（`aborted` / `unavailable`）。 */
  networkState?: NetworkCaptureState;
  /** HAR 在会话工作目录下的相对路径。 */
  harPath?: string;
  harFailed?: boolean;
}

/** Extract plain text from an AssistantMessage's content blocks */
export function getAssistantText(msg: AssistantMessage): string {
  return msg.content
    .filter((b): b is TextContent => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

/** 旧回复可用最后一次模型调用的开始时间和耗时还原完成时间。 */
export function getAssistantCompletionTime(msg: AssistantMessage & { completedAt?: number }): number | undefined {
  if (msg.stopReason !== 'stop' && msg.stopReason !== 'length') return;
  if (msg.completedAt !== undefined && Number.isFinite(msg.completedAt)) return msg.completedAt;
  const duration = msg.durationMs;
  if (!Number.isFinite(msg.timestamp) || duration === undefined || !Number.isFinite(duration) || duration < 0) return;
  return msg.timestamp + duration;
}

/** Extract thinking blocks from an AssistantMessage (skips empty summaries) */
export function getThinkingBlocks(msg: AssistantMessage): ThinkingContent[] {
  return msg.content.filter(
    (b): b is ThinkingContent => b.type === 'thinking' && !!b.thinking?.trim(),
  );
}

/** Extract tool calls from an AssistantMessage */
export function getToolCalls(msg: AssistantMessage): ToolCall[] {
  return msg.content.filter((b): b is ToolCall => b.type === 'toolCall');
}

/** Find the ToolResultMessage for a given tool call id */
export function findToolResult(
  messages: readonly AgentMessage[],
  toolCallId: string,
): ToolResultMessage | undefined {
  return messages.find(
    (m): m is ToolResultMessage =>
      m.role === 'toolResult' && m.toolCallId === toolCallId,
  );
}

/** 信封末尾那个 `<user-request>` 块：`{ start, end, text }`，没有则 null。 */
interface UserRequestBlock {
  /** `<user-request>` 开标签在原串里的下标。 */
  start: number;
  /** 闭标签之后的下标（切片用的右开区间）。 */
  end: number;
  text: string;
}

/**
 * 定位信封的**末块** `<user-request>`。
 *
 * 判据是位置而非正则匹配：`composeUserMessage` 恒把请求块放在最后，所以合法的信封必然
 * 以 `</user-request>` 收尾；开标签取附件块之后的第一个。
 *
 * 附件正文可包含信封标签，先按附件边界跳过。取最后一个开标签会误选正文里的字面量。
 */
function matchUserRequest(raw: string): UserRequestBlock | null {
  const trimmed = raw.trimEnd();
  if (!trimmed.endsWith(USER_REQUEST_CLOSE)) return null;
  let start = trimmed.indexOf(USER_REQUEST_OPEN);
  if (start < 0) return null;
  let prefixStart = 0;
  const attachmentsStart = trimmed.indexOf(ATTACHMENTS_OPEN);
  if (attachmentsStart >= 0 && attachmentsStart < start) {
    const attachmentsEnd = findAttachmentsEnd(trimmed, attachmentsStart + ATTACHMENTS_OPEN.length);
    if (attachmentsEnd >= 0) {
      prefixStart = attachmentsEnd + ATTACHMENTS_CLOSE.length;
      start = trimmed.indexOf(USER_REQUEST_OPEN, prefixStart);
    }
  }
  const prompts = new RegExp(SLASH_PROMPT_RE_G);
  prompts.lastIndex = prefixStart;
  for (const prompt of trimmed.matchAll(prompts)) {
    if (start < 0 || prompt.index >= start) break;
    const end = prompt.index + prompt[0].length;
    if (end > start) start = trimmed.indexOf(USER_REQUEST_OPEN, end);
  }
  if (start < 0) return null;
  const bodyStart = start + USER_REQUEST_OPEN.length;
  const bodyEnd = trimmed.length - USER_REQUEST_CLOSE.length;
  if (bodyEnd < bodyStart) return null;
  return { start, end: trimmed.length, text: trimmed.slice(bodyStart, bodyEnd).trim() };
}

function findRequestBlock(blocks: readonly { type?: string; text?: string }[]): number {
  return blocks.findLastIndex(block => block.type === 'text' && typeof block.text === 'string' && matchUserRequest(block.text) !== null);
}

/** Extract the raw text string from a user message (handles string and block-array formats). */
export function getRawUserText(msg: Message): string {
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((b): b is { type: 'text'; text: string } => 'type' in b && b.type === 'text')
      .map(b => b.text)
      .join('');
  }
  return '';
}

export function extractComposerDisplay(msg: Message) {
  if (msg.role !== 'user') return;
  if (typeof msg.content === 'string') return readComposerDisplay(msg.content);
  for (let i = msg.content.length - 1; i >= 0; i--) {
    const block = msg.content[i];
    if (block.type !== 'text') continue;
    const display = readComposerDisplay(block.text);
    if (display) return display;
  }
}

export function stripComposerDisplayFromMessage(msg: Message): Message {
  if (msg.role !== 'user') return msg;
  if (typeof msg.content === 'string') {
    const content = stripComposerDisplay(msg.content);
    return content === msg.content ? msg : { ...msg, content };
  }
  if (!Array.isArray(msg.content)) return msg;
  let changed = false;
  const content = msg.content.map((block) => {
    if (block.type !== 'text' || typeof block.text !== 'string') return block;
    const text = stripComposerDisplay(block.text);
    if (text === block.text) return block;
    changed = true;
    return { ...block, text };
  });
  return changed ? { ...msg, content } : msg;
}

const SLASH_PROMPT_RE = /<slash-prompt name="([^"]*)">\n?([\s\S]*?)\n?<\/slash-prompt>/;
const SLASH_PROMPT_RE_G = new RegExp(SLASH_PROMPT_RE.source, 'g');

/** Extract the user's actual input text from a structured user message.
 *  Reads the content of the <user-request> block.
 *
 *  只挂了斜杠提示词、一个字没打的那一轮，请求块里放的是指向提示词块的占位句
 *  （`SLASH_PROMPT_ONLY_REQUEST`，见 lib/ai-config/slash-prompt.ts）。那句话是写给
 *  模型看的，不是用户的输入——这里当作空文本，免得它出现在用户气泡和 ↑ 历史里。 */
export function extractUserText(msg: Message): string {
  if (msg.role !== 'user') return '';
  const raw = getRawUserText(msg);
  // 没有信封包裹的裸文本只剩一种来源：划词动作「在侧边栏继续」固化下来的页面文本
  //（UI 的乐观消息现在也带完整信封，见 dispatchPrompt）。那种情况整段就是用户的话。
  const requestBlock = Array.isArray(msg.content) ? msg.content[findRequestBlock(msg.content)] : undefined;
  const match = requestBlock?.type === 'text' ? matchUserRequest(requestBlock.text) : matchUserRequest(raw);
  const text = match ? match.text : stripComposerDisplay(raw).trim();
  // 占位句是精确匹配。用户恰好手打出这句一模一样的英文时会被当成空文本（气泡与 ↑
  // 历史里都看不到它）——概率可以忽略，且代价只是少显示一行，不值得为它把「没打字」
  // 这个信号改成一个用户敲不出来的结构标记。
  if (text === SLASH_PROMPT_ONLY_REQUEST && SLASH_PROMPT_RE.test(raw)) return '';
  if (text === SELECTED_SKILLS_ONLY_REQUEST && raw.includes('<selected-skills>')) return '';
  return text;
}

/** Names are stored in the structured user message and survive session reload. */
export function extractSelectedSkillNames(msg: Message): string[] {
  if (msg.role !== 'user') return [];
  const raw = getRawUserText(msg);
  const block = raw.match(/<selected-skills>([\s\S]*?)<\/selected-skills>/)?.[1] ?? '';
  return [...block.matchAll(/<skill name="([^"]*)"/g)].map((match) => unescapeXml(match[1]));
}

/** 取出这一轮携带的斜杠提示词（名字 + 正文，可多条，按出现顺序），没有则返回 []。
 *  与 `buildSlashPromptBlock` 反向对应；`name` 建块时按属性转义过，这里还原回去。 */
export function extractSlashPrompts(msg: Message): { name: string; body: string }[] {
  if (msg.role !== 'user') return [];
  return [...getRawUserText(msg).matchAll(SLASH_PROMPT_RE_G)].map((match) => ({ name: unescapeXml(match[1]), body: match[2] }));
}

const ELEMENT_RE = /<selected-element\s+selector="([^"]*)"[^>]*>/g;
const ELEMENT_BODY_RE = /^\n  path: ([^\n]*)\n  tag: ([^\n]*)\n  attributes: ([^\n]*)(?:\n  text: ([\s\S]*?))?(?:\n  rect: [^\n]*)?\n<\/selected-element>/;
const FILE_RE = /<attached-file\s+name="([^"]*)"\s+type="([^"]*)"(?: content-length="(\d+)")?>/g;
const FOLDER_RE = /<attached-folder name="([^"]*)" file-count="\d+" workspace-relative-path="([^"]*)" \/>/;
// Body is XML-escaped JSON. Recorded `<`/`>`/`&` chars are encoded as
// entities so they can't fake a `</recording>` or `</attachments>` close
// tag, keeping the non-greedy boundary unambiguous.
// 属性按名字解析（顺序无关，新旧信封都认）：旧消息只有 name / mime / event-count /
// duration-ms / truncated，开了网络录制的还有 network-count / har 等。
// 属性值里的 `"` 已转义、`>` 没有转义，所以按「名="值"」逐个匹配，而不是找第一个 `>`。
const RECORDING_RE = /<recording((?:\s+[\w-]+="[^"]*")+)\s*>\n([\s\S]*?)\n<\/recording>/g;
const ATTRIBUTE_RE = /([\w-]+)="([^"]*)"/g;
const ATTACHMENTS_OPEN = '<attachments>';
const ATTACHMENTS_CLOSE = '</attachments>';

function attachedFileEnd(text: string, start: number, length: string | undefined) {
  const close = length === undefined ? text.indexOf('</attached-file>', start) : start + 1 + Number(length);
  const marker = length === undefined ? '</attached-file>' : '\n</attached-file>';
  return close >= start && text.startsWith(marker, close) ? { close, end: close + marker.length } : undefined;
}

function findAttachmentsEnd(text: string, start: number): number {
  const markers = new RegExp(FILE_RE.source + '|' + ATTACHMENTS_CLOSE, 'g');
  markers.lastIndex = start;
  for (let marker = markers.exec(text); marker; marker = markers.exec(text)) {
    if (marker[0] === ATTACHMENTS_CLOSE) return marker.index;
    const file = attachedFileEnd(text, markers.lastIndex, marker[3]);
    if (file) markers.lastIndex = file.end;
  }
  return -1;
}

type ParsedFolder = FolderOfficeMetadata & {
  name: string;
  workspacePath: string;
};

export function extractFolderAttachments(msg: Message): ParsedFolder[] {
  if (msg.role !== 'user') return [];
  const raw = getRawUserText(msg);
  const start = raw.indexOf('<attachments>');
  const end = raw.lastIndexOf('</attachments>', matchUserRequest(raw)?.start ?? raw.length);
  if (start < 0 || end < start) return [];
  const text = raw.slice(start, end);
  const pattern = new RegExp(FILE_RE.source + '|' + FOLDER_RE.source, 'g');
  const folders: ParsedFolder[] = [];
  const folderOffice = extractComposerDisplay(msg)?.folderOffice;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (match[4] !== undefined) {
      const workspacePath = unescapeXml(match[5]);
      const folder: ParsedFolder = { name: unescapeXml(match[4]), workspacePath };
      const relative = (full: string) => {
        const path = full.slice(workspacePath.length + 1);
        return full.startsWith(workspacePath + '/') && isFolderRelativePath(path) ? path : undefined;
      };
      const office = /^\n{1,2}<office-preview path="([^"]*)">[^]*?\n<\/office-preview>/.exec(text.slice(pattern.lastIndex));
      if (office) {
        folder.officeTextPath = relative(unescapeXml(office[1]));
        pattern.lastIndex += office[0].length;
      }
      const manifest = /^\n{1,2}<office-manifest>\n([^\n]*)\n<\/office-manifest>/.exec(text.slice(pattern.lastIndex));
      if (manifest) {
        try {
          const data = JSON.parse(unescapeXml(manifest[1]));
          if (Array.isArray(data?.entries)) {
            folder.officeEntries = data.entries.flatMap((entry: { path?: unknown; textPath?: unknown; error?: unknown } | null) => {
              if (typeof entry?.path !== 'string' || !isFolderRelativePath(entry.path)) return [];
              const textPath = typeof entry.textPath === 'string' ? relative(entry.textPath) : undefined;
              return [{ path: entry.path, textPath, error: typeof entry.error === 'string' ? entry.error : undefined }];
            });
          }
        } catch {
          // 旧消息里的预览索引损坏时仍可读取原文件。
        }
        pattern.lastIndex += manifest[0].length;
      }
      const saved = folderOffice && Object.hasOwn(folderOffice, workspacePath) ? folderOffice[workspacePath] : undefined;
      folders.push({ ...folder, ...saved, name: folder.name, workspacePath });
      continue;
    }
    const file = attachedFileEnd(text, pattern.lastIndex, match[3]);
    if (file) pattern.lastIndex = file.end;
  }
  return folders;
}

// 网络录制状态的全集：用 Record 列出，新增状态时这里不补就编译不过
const NETWORK_STATES: Record<NetworkCaptureState, true> = { active: true, aborted: true, unavailable: true };

function isNetworkState(value: string | undefined): value is NetworkCaptureState {
  return value !== undefined && Object.hasOwn(NETWORK_STATES, value);
}

/** Extract attachment metadata from a user message for display in the chat bubble. */
export function extractUserAttachments(msg: Message): ParsedUserAttachments {
  const result: ParsedUserAttachments = { images: [], elements: [], files: [], recordings: [] };
  if (msg.role !== 'user') return result;

  // Extract images from content blocks
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if ('type' in block && block.type === 'image') {
        const img = block as ImageContent;
        result.images.push({ data: img.data, mimeType: img.mimeType });
      }
    }
  }

  // Extract element/file metadata from the <attachments> block
  const raw = getRawUserText(msg);
  const attachmentStart = raw.indexOf(ATTACHMENTS_OPEN);
  const attachmentBody = attachmentStart + ATTACHMENTS_OPEN.length;
  const attachmentEnd = attachmentStart >= 0 ? findAttachmentsEnd(raw, attachmentBody) : -1;
  const attachBlock = attachmentEnd >= 0 ? raw.slice(attachmentBody, attachmentEnd) : '';

  for (const m of attachBlock.matchAll(ELEMENT_RE)) {
    const body = attachBlock.slice(m.index + m[0].length).match(ELEMENT_BODY_RE);
    const attributes = Object.fromEntries(Array.from((body?.[3] ?? '').matchAll(ATTRIBUTE_RE),
      ([, key, value]) => [key, unescapeXml(value)]));
    result.elements.push({ type: 'element', selector: unescapeXml(m[1]),
      path: body?.[1] ?? '', tagName: body?.[2] ?? '', attributes, textContent: body?.[4] });
  }
  // Read length-tagged bodies by position so literal closing tags in a file
  // retain their original meaning when the attachment is copied back.
  const fileStart = raw.indexOf('<attachments>');
  const fileEnd = matchUserRequest(raw)?.start ?? raw.length;
  if (fileStart >= 0 && fileStart < fileEnd) {
    const end = raw.lastIndexOf('</attachments>', fileEnd);
    const files = raw.slice(fileStart, end);
    const pattern = new RegExp(FILE_RE);
    for (let match = pattern.exec(files); match; match = pattern.exec(files)) {
      const start = pattern.lastIndex;
      const file = attachedFileEnd(files, start, match[3]);
      const body = file ? files.slice(start, file.close) : undefined;
      result.files.push({
        name: unescapeXml(match[1]),
        type: unescapeXml(match[2]),
        content: match[3] === undefined ? body?.replace(/^\n|\n$/g, '') : body?.slice(1),
      });
      if (file) pattern.lastIndex = file.end;
    }
  }
  for (const m of attachBlock.matchAll(RECORDING_RE)) {
    const attrs = new Map([...m[1].matchAll(ATTRIBUTE_RE)].map(([, key, value]) => [key, unescapeXml(value)]));
    const count = (key: string) => (attrs.has(key) ? Number(attrs.get(key)) : undefined);
    const networkState = attrs.get('network-state');
    result.recordings.push({
      name: attrs.get('name') ?? '',
      eventCount: count('event-count') ?? 0,
      durationMs: count('duration-ms') ?? 0,
      truncated: attrs.get('truncated') === 'true',
      json: unescapeXml(m[2]),
      ...(attrs.has('network-count') ? { networkCount: count('network-count') } : {}),
      ...(attrs.has('filtered-count') ? { filteredCount: count('filtered-count') } : {}),
      ...(isNetworkState(networkState) ? { networkState } : {}),
      ...(attrs.has('har') ? { harPath: attrs.get('har') } : {}),
      ...(attrs.get('har-failed') === 'true' ? { harFailed: true } : {}),
    });
  }

  return result;
}

/**
 * Compute the transcript slice that "retry" should restart from: everything
 * up to and including the most recent user message. Drops the failed/unwanted
 * assistant turn plus any orphan toolUse / toolResult blocks that came after it.
 *
 * Returns `null` when no user message exists — callers should treat this as
 * "nothing to retry" (the UI normally prevents this, but defensive).
 *
 * 轮内压缩会把摘要追加在最后一条 user **之后**，这里照样把它切掉——**不要**特判保留。
 * 两个理由：一是返回值必须是原数组的**连续前缀**，调用方拿 `truncated.length` 当作树上
 * 保留的前缀长度去回卷 lane、裁 `entryIds`、压水位线，塞一条位置对不上的摘要进来会让
 * 内存转录与树彻底错位（摘要被误附上别人的 entryId、且永远不会落树）；二是语义上本来
 * 就该切掉——retry 丢弃的是整轮，而那条摘要摘的正是这一轮里的内容，它的 `retainedTail`
 * 指向的也是同一批被丢弃的消息，留下来只会让模型从被撤销的工具结果接着往下写。切掉后
 * 上下文比压缩前更小，不存在「retry 把超长上下文重新发出去」的问题。
 *
 * Shared by the background `retry()` and the sidepanel's optimistic UI update
 * so both sides truncate identically — multi-window reconciliation never flickers.
 */
export function truncateForRetry<M extends { role: string }>(messages: M[]): M[] | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      return messages.slice(0, i + 1);
    }
  }
  return null;
}

/**
 * 把 user 消息的正文替换为新文本（消息编辑，issue #44），保留附件结构：
 * - 有 `<user-request>` 包裹（composeUserMessage 的产物）时只替换其内文，
 *   `<attachments>` 等兄弟块原样保留；
 * - 无包裹（划词固化等裸文本）时替换整段文本；
 * - content 为块数组时替换**最后**一个含末尾请求块的 text 块（无则第一个 text 块；
 *   一个 text 块都没有则追加一个），image 等其它块不动。
 *
 * 与后台 editMessage / 前端乐观更新共用，保证多窗口收敛时两侧算出同一形状。
 * 纯函数、不改入参。
 */
export function replaceUserText<M extends Message>(msg: M, newText: string, display?: ComposerDisplay): M {
  // 只替换**末尾**那个 `<user-request>`（理由见 matchUserRequest）。按下标切片而非
  // String.replace，顺带也避开了 newText 里的 `$&` / `$1` 被当特殊模式展开。
  const folderOffice = extractComposerDisplay(msg)?.folderOffice;
  const displayPrefix = wrapComposerDisplay(display && folderOffice ? { ...display, folderOffice } : display);
  const replaceInRaw = (raw: string): string => {
    const match = matchUserRequest(raw);
    if (!match) return displayPrefix + newText;
    return (
      displayPrefix + stripComposerDisplay(raw.slice(0, match.start)) +
      wrapUserRequest(newText) +
      raw.slice(match.end)
    );
  };

  if (typeof msg.content === 'string') {
    return { ...msg, content: replaceInRaw(msg.content) };
  }
  if (Array.isArray(msg.content)) {
    const blocks = msg.content as { type?: string; text?: string }[];
    // 从后往前找：请求块恒在信封末尾，因此带着它的必然是**最后**一个符合条件的 text
    // 块。从前往后找会被前面块里的字面量骗走，改错地方而不报错。
    let target = findRequestBlock(blocks);
    if (target < 0) target = blocks.findIndex((b) => b.type === 'text');
    if (target < 0) {
      return { ...msg, content: [...blocks, { type: 'text', text: displayPrefix + newText }] } as M;
    }
    const content = blocks.map((b, i) =>
      i === target ? { ...b, text: replaceInRaw(b.text ?? '') } : b,
    );
    return { ...msg, content } as M;
  }
  return msg;
}

// ─── 消息形态规整（类型契约兜底）───

/** 把单个内容块里为 null / undefined 的字符串字段兜成空串；块无需矫正时原样返回同一引用 */
function sanitizeBlock(block: unknown): unknown {
  if (!block || typeof block !== 'object') return block;
  const b = block as Record<string, unknown>;
  // text / thinking / name 在 pi 类型里都是 string；个别 provider 返回或旧数据可能落成
  // null，`== null` 同时覆盖 null 与 undefined
  if (b.type === 'text' && b.text == null) return { ...b, text: '' };
  if (b.type === 'thinking' && b.thinking == null) return { ...b, thinking: '' };
  if (b.type === 'toolCall' && b.name == null) return { ...b, name: '' };
  return block;
}

/** 矫正一个内容块数组；无改动时原样返回同一引用，只复制受影响的块 */
function sanitizeBlocks(blocks: unknown[]): unknown[] {
  let out: unknown[] | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const original = blocks[i];
    const fixed = sanitizeBlock(original);
    if (fixed !== original && out === null) out = blocks.slice(0, i);
    if (out !== null) out.push(fixed);
  }
  return out ?? blocks;
}

/** pi 可能显式写入值为 undefined 的可选字段，而 durable payload 契约要求这类字段必须省略 */
function omitUndefinedFields<T extends object>(value: T): T {
  const record = value as Record<string, unknown>;
  let out: Record<string, unknown> | null = null;
  for (const key of Object.keys(record)) {
    if (record[key] !== undefined) continue;
    out ??= { ...record };
    delete out[key];
  }
  return (out ?? value) as T;
}

/** 矫正一条消息；无改动时原样返回同一引用 */
function sanitizeMessage(msg: AgentMessage): AgentMessage {
  // 仅标准 Message 角色带 content；compactionSummary 等自定义消息无 content 字段，跳过，
  // 避免给它们凭空塞一个 content
  if (msg.role !== 'user' && msg.role !== 'assistant' && msg.role !== 'toolResult') {
    return msg;
  }
  const clean = omitUndefinedFields(msg);
  const content: unknown = (clean as Message).content;
  // 顶层 content 缺失 → 空数组（对齐 pi transformMessages 的规整）
  if (content == null) {
    return { ...clean, content: [] } as AgentMessage;
  }
  // 字符串 content（常见于 user 消息）无嵌套块，原样返回
  if (!Array.isArray(content)) {
    return clean;
  }
  const fixed = sanitizeBlocks(content);
  return fixed === content ? clean : ({ ...clean, content: fixed } as AgentMessage);
}

/**
 * 把消息整形回 pi 的类型契约后再送入 pi。个别 provider 返回 / 旧会话数据可能让
 * assistant 内容块的 `text` / `thinking` / `name` 落成 `null`，而 pi 的 token 估算器
 * （`clampMaxTokensToContext` → `estimateMessageTokens`）对这些字段无保护地取 `.length`，
 * 一旦命中就整轮抛「Cannot read properties of null (reading 'length')」，把对话卡死
 * （issue #43）。上游把这类归为「调用方违反类型契约」不予修复（earendil-works/pi
 * #6568 等），故在此把 null / undefined 兜成空串，顶层缺失的 content 兜成空数组。
 *
 * copy-on-write：整条数组 / 消息 / 块在无需矫正时一律返回同一引用，仅在实际需要矫正时
 * 才复制受影响的那一层，因此热路径（每轮 convertToLlm）在常态下零分配、只做一次扫描。
 * 纯函数、不改动入参
 */
export function sanitizeAgentMessages(messages: AgentMessage[]): AgentMessage[] {
  let out: AgentMessage[] | null = null;
  for (let i = 0; i < messages.length; i++) {
    const original = messages[i];
    const fixed = sanitizeMessage(original);
    if (fixed !== original && out === null) out = messages.slice(0, i);
    if (out !== null) out.push(fixed);
  }
  return out ?? messages;
}
