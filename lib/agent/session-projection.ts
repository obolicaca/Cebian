/**
 * 会话树 ↔ 线性消息的双向映射。
 *
 * 投影方向（`projectEntries` / `entriesToMessages`）：把一条分支上的 entry 序列
 * 还原成 `AgentMessage[]`，供 agent 水合（`agent.state.messages`）、IPC 广播与 UI
 * 渲染共用——三者看到同一个数组。LLM 边界的过滤 / 折叠仍由 convertToLlm /
 * transformContext 负责，本投影不做 LLM 裁剪。
 *
 * 写入方向（`messageToEntryBody`）：一条消息在树上的 entry 形态（去掉
 * id / seq / parentId / timestamp 的 body），是投影的逆映射，被两处共用：
 * - 运行时追加（session-store 的 append 入口）；
 * - v1→v2 迁移（lib/persistence/migrate-messages.ts，自行补 id / seq / 时间戳）。
 * round-trip 无损不变式由 migrate-messages.test.ts 钉死（compactionSummary 的
 * 脏字段会在写入方向被归一化，见该文件头注）。
 *
 * 各 entry 类型的投影：
 * - `message` → 原样透出（含 user / assistant / toolResult 与未知自定义 role）；
 * - `compaction` → 一条 `compactionSummary` 自定义消息（`details.dropped` 还原成
 *   消息上的 `dropped` 标志）；非空 `retainedTail`
 *   会挂回消息（transformContext 依赖它重建「摘要 + 保留区」的 LLM 视图），
 *   entry 之前的原文消息仍在链上，故 retainedTail 不展开成独立消息；
 * - `custom(permissionRequest)` → 一条 `permissionRequest` 消息；若其后有对应的
 *   `custom(permissionDecision)` entry（append-only 的决策回写），折叠最新决策；
 * - `custom(permissionDecision)` → 不单独成消息（已折叠，也不占 entryIds 位）；
 * - `model_change` / `thinking_level_change` / `active_tools_change` /
 *   `branch_summary` → 不进消息流（分支摘要的呈现由分支导航子任务另行处理）。
 */
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Entry } from '@/lib/shims/pi-harness/session/types';
import { getRetainedTail, isCompactionSummary, type CompactionSummaryMessage } from './compaction-summary';
import {
  isPermissionRequest,
  PERMISSION_DECISION_CUSTOM_TYPE,
  PERMISSION_REQUEST_CUSTOM_TYPE,
  type PermissionDecisionEntryData,
  type PermissionRequestEntryData,
  type PermissionRequestMessage,
} from './tool-permissions';

/** 投影结果：`messages[i]` 由 `entryIds[i]` 对应的 entry 产出（两数组等长对齐）。
 *  编排层靠这份对齐把「数组下标语义」（重试截断、消息编辑）翻译成树操作
 *  （moveLane 到目标 entry）。 */
interface ProjectedBranch {
  messages: AgentMessage[];
  entryIds: string[];
}

/**
 * compaction entry 的 `details`（pi 给每条目留的结构化侧信道），持久化压缩的补充元数据：
 * - `dropped`：是否属于「早期历史被直接丢弃」的兜底标记（必须落库，避免冷加载把空摘要
 *   误发成 `<summary></summary>`）；
 * - `strategy` / `tokensAfter` / `durationMs` / `archivedCount` / `prunedCount` / `focus` /
 *   `archivePaths`：轻量微压缩与摘要压缩的可观测统计和归档回溯索引。
 */
interface CompactionEntryDetails {
  dropped?: true;
  strategy?: 'full' | 'light';
  tokensAfter?: number;
  durationMs?: number;
  archivedCount?: number;
  prunedCount?: number;
  focus?: string;
  archivePaths?: string[];
}

/** 一条消息在树上的 entry 形态（不含 id / seq / parentId / timestamp 的 body）。 */
type EntryBody =
  | { type: 'message'; message: AgentMessage }
  | {
      type: 'compaction';
      summary: string;
      retainedTail: AgentMessage[];
      tokensBefore: number;
      details?: CompactionEntryDetails;
    }
  | { type: 'custom'; customType: string; data: unknown };

/** 消息 → entry body（投影的逆映射，归一化 compactionSummary 的脏字段）。 */
function messageToEntryBody(msg: AgentMessage): EntryBody {
  if (isCompactionSummary(msg)) {
    const details: CompactionEntryDetails = {};
    if (msg.dropped) details.dropped = true;
    if (msg.strategy === 'full' || msg.strategy === 'light') details.strategy = msg.strategy;
    if (typeof msg.tokensAfter === 'number' && Number.isFinite(msg.tokensAfter)) details.tokensAfter = msg.tokensAfter;
    if (typeof msg.durationMs === 'number' && Number.isFinite(msg.durationMs)) details.durationMs = msg.durationMs;
    if (typeof msg.archivedCount === 'number' && Number.isFinite(msg.archivedCount)) details.archivedCount = msg.archivedCount;
    if (typeof msg.prunedCount === 'number' && Number.isFinite(msg.prunedCount)) details.prunedCount = msg.prunedCount;
    if (typeof msg.focus === 'string' && msg.focus.trim()) details.focus = msg.focus;
    if (Array.isArray(msg.archivePaths) && msg.archivePaths.length > 0) {
      const validPaths = msg.archivePaths.filter((p): p is string => typeof p === 'string' && p.length > 0);
      if (validPaths.length > 0) details.archivePaths = validPaths;
    }
    return {
      type: 'compaction',
      summary: typeof msg.summary === 'string' ? msg.summary : '',
      retainedTail: getRetainedTail(msg),
      tokensBefore: Number.isFinite(msg.tokensBefore) ? msg.tokensBefore : 0,
      ...(Object.keys(details).length > 0 ? { details } : {}),
    };
  }
  if (isPermissionRequest(msg)) {
    const { role: _role, ...data } = msg;
    return { type: 'custom', customType: PERMISSION_REQUEST_CUSTOM_TYPE, data };
  }
  return { type: 'message', message: msg };
}

function projectEntries(entries: readonly Entry[]): ProjectedBranch {
  // 决策折叠索引：同一 toolCallId 取最后一条 decision（正常只会有一条）
  const decisions = new Map<string, PermissionDecisionEntryData>();
  for (const entry of entries) {
    if (entry.type === 'custom' && entry.customType === PERMISSION_DECISION_CUSTOM_TYPE) {
      const data = entry.data as PermissionDecisionEntryData;
      if (data && typeof data.toolCallId === 'string') decisions.set(data.requestId ?? data.toolCallId, data);
    }
  }

  const messages: AgentMessage[] = [];
  const entryIds: string[] = [];
  for (const entry of entries) {
    switch (entry.type) {
      case 'message':
        messages.push(entry.message);
        entryIds.push(entry.id);
        break;
      case 'compaction': {
        const details = entry.details as CompactionEntryDetails | undefined;
        const dropped = details?.dropped === true;
        const archivePaths = Array.isArray(details?.archivePaths)
          ? details.archivePaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
          : [];
        const summary: CompactionSummaryMessage = {
          role: 'compactionSummary',
          summary: entry.summary,
          tokensBefore: entry.tokensBefore,
          timestamp: entry.timestamp,
          ...(entry.retainedTail.length > 0 ? { retainedTail: entry.retainedTail } : {}),
          ...(dropped ? ({ dropped: true } as const) : {}),
          ...(details?.strategy === 'full' || details?.strategy === 'light'
            ? { strategy: details.strategy }
            : {}),
          ...(typeof details?.tokensAfter === 'number' && Number.isFinite(details.tokensAfter)
            ? { tokensAfter: details.tokensAfter }
            : {}),
          ...(typeof details?.durationMs === 'number' && Number.isFinite(details.durationMs)
            ? { durationMs: details.durationMs }
            : {}),
          ...(typeof details?.archivedCount === 'number' && Number.isFinite(details.archivedCount)
            ? { archivedCount: details.archivedCount }
            : {}),
          ...(typeof details?.prunedCount === 'number' && Number.isFinite(details.prunedCount)
            ? { prunedCount: details.prunedCount }
            : {}),
          ...(typeof details?.focus === 'string' && details.focus.trim()
            ? { focus: details.focus }
            : {}),
          ...(archivePaths.length > 0 ? { archivePaths } : {}),
        };
        messages.push(summary);
        entryIds.push(entry.id);
        break;
      }
      case 'custom': {
        if (entry.customType !== PERMISSION_REQUEST_CUSTOM_TYPE) break;
        const data = entry.data as PermissionRequestEntryData;
        // 与 decision 侧同款防御：畸形 entry（data 缺失）跳过，不让整次水合投影抛错
        if (!data || typeof data.toolCallId !== 'string') break;
        const resolved = decisions.get(data.requestId ?? data.toolCallId);
        const message: PermissionRequestMessage = {
          role: 'permissionRequest',
          ...data,
          ...(resolved ? { decision: resolved.decision } : {}),
        };
        messages.push(message);
        entryIds.push(entry.id);
        break;
      }
      default:
        break;
    }
  }
  return { messages, entryIds };
}

/** 只要消息数组的便捷形态（测试 / 不需要 entry 对齐的消费者）。 */
function entriesToMessages(entries: readonly Entry[]): AgentMessage[] {
  return projectEntries(entries).messages;
}

/** 一个分支点的信息（挂在当前分支的 entry 上）：该 entry 在其兄弟中的位置与
 *  全部兄弟 id（seq 序）。UI 据此渲染「‹ 2/3 ›」切换器并发起 switch_branch。 */
interface BranchEntryInfo {
  index: number;
  count: number;
  siblings: string[];
}

/** entry 是否会投影成一条消息（必须与 projectEntries 的产出口径一致，含其对
 *  畸形 permissionRequest 的防御跳过）。分支兄弟只数这类 entry——decision /
 *  model_change 等不可见 entry 不该撑大「2/3」的分母，投影为空的畸形 entry 也
 *  不该成为切过去一片空白的「幽灵分支」。 */
function isProjectableEntry(entry: Entry): boolean {
  if (entry.type === 'message' || entry.type === 'compaction') return true;
  if (entry.type !== 'custom' || entry.customType !== PERMISSION_REQUEST_CUSTOM_TYPE) return false;
  const data = entry.data as PermissionRequestEntryData;
  return !!data && typeof data.toolCallId === 'string';
}

/**
 * 计算当前分支上所有分支点的信息：对分支上的每个 entry，若其 parent 名下有
 * ≥2 个可投影兄弟（retry 产生的并列回复 / 编辑产生的并列提问），记录它在兄弟
 * 中的位置。稀疏结构——无分支的 entry 不出现。
 *
 * @param allEntries 整棵树的 entry（oldestFirst，即 seq 序）
 * @param branchEntryIds 当前分支的投影对齐表（projectEntries 的 entryIds）
 */
function buildBranchInfo(
  allEntries: readonly Entry[],
  branchEntryIds: readonly string[],
): Record<string, BranchEntryInfo> {
  const byId = new Map<string, Entry>();
  const childrenByParent = new Map<string | null, Entry[]>();
  for (const entry of allEntries) {
    byId.set(entry.id, entry);
    if (!isProjectableEntry(entry)) continue;
    const bucket = childrenByParent.get(entry.parentId);
    if (bucket) bucket.push(entry);
    else childrenByParent.set(entry.parentId, [entry]);
  }
  const info: Record<string, BranchEntryInfo> = {};
  for (const id of branchEntryIds) {
    const entry = byId.get(id);
    if (!entry) continue;
    const siblings = childrenByParent.get(entry.parentId) ?? [];
    if (siblings.length < 2) continue;
    const index = siblings.findIndex((s) => s.id === id);
    if (index < 0) continue;
    info[id] = { index, count: siblings.length, siblings: siblings.map((s) => s.id) };
  }
  return info;
}

/** 从目标版本沿最近写入的后续分支走到叶子。 */
function latestBranchLeaf(entries: readonly Entry[], entryId: string): string {
  const latestChild = new Map<string, string>();
  for (const entry of entries) {
    if (entry.parentId !== null) latestChild.set(entry.parentId, entry.id);
  }
  let leaf = entryId;
  for (let child = latestChild.get(leaf); child !== undefined; child = latestChild.get(leaf)) leaf = child;
  return leaf;
}

/** 关联结果按祖先中的实际调用匹配；其他分支可能合法地复用同一个 toolCallId。 */
function planMessageDeletion(entries: readonly Entry[], entryId: string) {
  const target = entries.find(entry => entry.id === entryId);
  if (target?.type !== 'message' || (target.message.role !== 'user' && target.message.role !== 'assistant')) return;
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const children = new Map<string | null, Entry[]>();
  for (const entry of entries) {
    const siblings = children.get(entry.parentId);
    if (siblings) siblings.push(entry);
    else children.set(entry.parentId, [entry]);
  }

  const entryIds = new Set([entryId]);
  if (target.message.role === 'assistant' && (target.message as AssistantMessage).stopReason !== 'toolUse') {
    // 收尾回复之前可能有多轮工具调用。只回溯此版本独占的调用，遇到共享分支、
    // 用户消息或上一个已结束的回复就停下。
    let parent = target.parentId === null ? undefined : byId.get(target.parentId);
    while (parent && children.get(parent.id)?.length === 1) {
      if (parent.type === 'message') {
        const message = parent.message;
        if (message.role === 'assistant' && (message as AssistantMessage).stopReason === 'toolUse') {
          entryIds.add(parent.id);
        } else if (message.role !== 'toolResult') {
          break;
        }
      }
      parent = parent.parentId === null ? undefined : byId.get(parent.parentId);
    }
  }

  const callsByEntry = new Map<string, ReadonlySet<string>>();
  const emptyCalls = new Set<string>();
  for (const entry of entries) {
    const inherited = entry.parentId === null ? undefined : callsByEntry.get(entry.parentId);
    if (!inherited && !entryIds.has(entry.id)) continue;
    let calls = inherited ?? emptyCalls;
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      const own = new Set(((entry.message as AssistantMessage).content ?? []).flatMap(
        block => block.type === 'toolCall' ? [block.id] : [],
      ));
      if (entryIds.has(entry.id)) calls = new Set([...calls, ...own]);
      else if (own.size && calls.size) calls = new Set([...calls].filter(id => !own.has(id)));
    } else if (entry.type === 'message' && entry.message.role === 'user') {
      calls = emptyCalls;
    }
    callsByEntry.set(entry.id, calls);
    const toolCallId = entry.type === 'message' && entry.message.role === 'toolResult'
      ? (entry.message as ToolResultMessage).toolCallId
      : entry.type === 'custom' && (entry.customType === PERMISSION_REQUEST_CUSTOM_TYPE || entry.customType === PERMISSION_DECISION_CUSTOM_TYPE)
        ? (entry.data as PermissionRequestEntryData | undefined)?.toolCallId
        : undefined;
    // 下游摘要可能包含被删正文，清除派生摘要，让模型以后从保留的消息重新归纳。
    if (entry.type === 'compaction' || entry.type === 'branch_summary' || (toolCallId && calls.has(toolCallId))) {
      entryIds.add(entry.id);
    }
  }
  let node: Entry | undefined = target;
  while (node) {
    if (node.type === 'message') {
      if (node.message.role === 'user' && node !== target) break;
      if (node.message.role === target.message.role) {
        const siblings = (children.get(node.parentId) ?? []).filter(entry => entry.type === 'message' &&
          entry.message.role === target.message.role);
        const index = siblings.indexOf(node);
        const replacement = siblings[index - 1] ?? siblings[index + 1];
        if (replacement) return { entryIds: [...entryIds], mainLeafId: latestBranchLeaf(entries, replacement.id) };
      }
    }
    node = node.parentId === null ? undefined : byId.get(node.parentId);
  }
  return { entryIds: [...entryIds], mainLeafId: undefined };
}

// ─── Public API ───

export { buildBranchInfo, entriesToMessages, isProjectableEntry, latestBranchLeaf, messageToEntryBody, planMessageDeletion, projectEntries };
export type { BranchEntryInfo, EntryBody, ProjectedBranch };
