// 工具执行前门禁和审批卡的共享契约。

import type {
  BeforeToolCallContext,
  BeforeToolCallResult,
} from '@earendil-works/pi-agent-core';
import { t } from '@/lib/i18n';
import { assertNever } from '@/lib/utils';
import { parsePermission } from '@/lib/tools/permissions';
import { TOOL_INTERACT } from '@/lib/tools/names';
import { pageTarget } from '@/lib/tools/page-target';
import { normalizeApprovalPolicy, requiresApproval, type ApprovalAction, type ApprovalPolicy } from './approval-policy';
import { bindToolApproval, classifyToolCall } from '@/lib/tools/tool-approval';
import { CHROME_API_WHITELIST } from '@/lib/tools/chrome-api-whitelist';

// ─── 决策与请求载荷 ───

/**
 * 用户对一次授权请求的最终决策：
 * - `once`：仅本次允许，放行但不持久化。
 * - `always`：始终允许此工具目标，放行并持久化授权。
 * - `denied`：用户点了「拒绝」按钮——明确否决。
 * - `dismissed`：用户没回应卡片、直接发了新消息——隐式未授权。
 *
 * `denied` 与 `dismissed` 都会阻止本次执行，区别只在给 LLM 的 reason 文案
 * 与 UI 卡片终态（拒绝=按钮高亮 / 发消息=整卡置灰）。
 */
type PermissionDecision = 'once' | 'always' | 'denied' | 'dismissed';

/**
 * 一次工具执行前的授权请求载荷（展示用）。
 * - `title`：已由对应 policy 渲染成成句文案（如「技能 X 想要执行 Y」）。
 * - `permissions`：保持原始 token（如 `chrome.cookies` / `bgFetch:...`），
 *   由 UI 经 `describePermission` 实时渲染成人话——固定词汇表，generic UI 自己掌握。
 */
interface PermissionRequest {
  toolCallId: string;
  toolName: string;
  title: string;
  permissions: string[];
  requestId?: string;
  sourceCode?: string;
  allowAlways?: boolean;
  alwaysInConversation?: boolean;
  alwaysScope?: 'related' | 'page-interaction';
}

/**
 * policy（ToolGate.check）提供的「展示信息」——只含与具体工具相关的字段。
 * 工具调用的身份（toolCallId / toolName）由通用门禁从 `context.toolCall`
 * 派生后补全，policy 拿不到也不该编造这些 id。
 */
type PermissionRequestDetails = Pick<PermissionRequest, 'title' | 'permissions' | 'requestId' | 'sourceCode' | 'allowAlways'>;

// ─── permissionRequest 自定义消息 ───

/**
 * 授权请求消息：当一个被 gate 拦截的工具在执行前需要授权时，被插入
 * `agent.state.messages`，跟随正常的持久化 / 广播 / UI 渲染管线。仿照
 * `compactionSummary`——`convertToLlm` 会把它过滤掉，不发给 provider，
 * 因此不破坏 assistant(toolCall) ↔ toolResult 的相邻性。
 *
 * 落点天然正确：`beforeToolCall` 触发时，请求该工具的 assistant 消息已经
 * push 进 messages，toolResult 还没生成，所以这条消息正好落在两者之间。
 *
 * `decision` 从 `pending` 起步；用户决策后由编排层回写为最终值，再次广播 +
 * 落库。转录里因此留下一条永久的授权审计记录。
 */
interface PermissionRequestMessage extends PermissionRequest {
  role: 'permissionRequest';
  decision: 'pending' | PermissionDecision;
  timestamp: number;
}

// 通过 pi-agent-core 官方的 declaration merging 扩展点，把 permissionRequest
// 注入 `AgentMessage` union，使其成为合法的 AgentMessage 成员（类型安全）。
declare module '@earendil-works/pi-agent-core' {
  interface CustomAgentMessages {
    permissionRequest: PermissionRequestMessage;
  }
}

/** 构造一条 pending 的授权请求消息。 */
function createPermissionRequestMessage(
  request: PermissionRequest,
): PermissionRequestMessage {
  return {
    role: 'permissionRequest',
    ...request,
    decision: 'pending',
    timestamp: Date.now(),
  };
}

/** 类型守卫：判断一条消息是否为 permissionRequest。 */
function isPermissionRequest(
  msg: { role: string },
): msg is PermissionRequestMessage {
  return msg.role === 'permissionRequest';
}

// ─── 会话树持久化契约（wire contract）───
//
// 树化存储（append-only entry 链）里，授权卡片以两条 CustomEntry 表达：
// - `permissionRequest`：卡片本体（data = PermissionRequestMessage 去掉 role），
//   插入时 decision 通常是 'pending'；
// - `permissionDecision`：用户决策后**追加**的一条（append-only 不改历史 entry），
//   投影层按 toolCallId 把最后一条 decision 折叠回卡片消息。
// 这两个 customType 字面量与 data 字段名是持久化契约，改动会破坏既有会话数据。

const PERMISSION_REQUEST_CUSTOM_TYPE = 'permissionRequest';
const PERMISSION_DECISION_CUSTOM_TYPE = 'permissionDecision';

/** permissionRequest CustomEntry 的 data 载荷。 */
type PermissionRequestEntryData = Omit<PermissionRequestMessage, 'role'>;

/** permissionDecision CustomEntry 的 data 载荷。 */
interface PermissionDecisionEntryData {
  toolCallId: string;
  requestId?: string;
  decision: PermissionDecision;
  timestamp: number;
}

// ─── 权限 token → 人话解释 ───

/**
 * 11 个 chrome.* 白名单 namespace 各自的 i18n key。类型 `Record<keyof typeof
 * CHROME_API_WHITELIST, string>` 把它锚定到白名单（唯一真值源）——白名单新增
 * namespace 却忘了在此补文案，会**编译失败**，而不是静默掉进 fallback。
 */
const CHROME_NS_I18N = {
  tabs: 'chat.permission.perm.chromeTabs',
  windows: 'chat.permission.perm.chromeWindows',
  alarms: 'chat.permission.perm.chromeAlarms',
  webNavigation: 'chat.permission.perm.chromeWebNavigation',
  bookmarks: 'chat.permission.perm.chromeBookmarks',
  history: 'chat.permission.perm.chromeHistory',
  cookies: 'chat.permission.perm.chromeCookies',
  topSites: 'chat.permission.perm.chromeTopSites',
  sessions: 'chat.permission.perm.chromeSessions',
  downloads: 'chat.permission.perm.chromeDownloads',
  notifications: 'chat.permission.perm.chromeNotifications',
} as const satisfies Record<keyof typeof CHROME_API_WHITELIST, string>;

/**
 * 把单个权限 token 渲染成给用户看的人话解释。词汇与解析统一走
 * `lib/tools/permissions.ts`（沙箱能力词汇），本函数只负责「判别联合 → i18n」。
 * 无法解析的 token（malformed / 未知）原样回显，至少让用户看到 token 本身。
 *
 * switch 用穷尽检查（assertNever）：将来新增一种权限 kind 必须在此补人话，
 * 漏掉则编译失败。chrome 分支查 `CHROME_NS_I18N`（白名单驱动），白名单外的
 * namespace 走带占位的 fallback。
 *
 * 在 UI 渲染时调用——i18n 实时生效，不在后台冻结成字符串。
 */
function describePermission(permission: string): string {
  if (permission === 'python.offline') return t('chat.permission.perm.pythonOffline');
  if (permission === 'javascript.offline') return t('chat.permission.perm.javascriptOffline');
  if (permission === 'code.crossLanguage') return t('chat.permission.perm.codeCrossLanguage');
  if (permission === 'shell.readonly') return t('chat.permission.perm.shellReadonly');
  if (permission === 'shell.write') return t('chat.permission.perm.shellWrite');
  if (permission === 'shell.destructive') return t('chat.permission.perm.shellDestructive');
  if (permission === 'shell.globalRead') return t('chat.permission.perm.shellGlobalRead');
  if (permission === 'shell.globalWrite') return t('chat.permission.perm.shellGlobalWrite');
  if (permission === 'shell.network') return t('chat.permission.perm.shellNetwork');
  const perm = parsePermission(permission);
  if (!perm) return permission;

  switch (perm.kind) {
    case 'pageExecuteJs':
      return t('chat.permission.perm.pageExecuteJs');
    case 'vfsRead':
      return t('chat.permission.perm.vfsRead');
    case 'vfsWrite':
      return t('chat.permission.perm.vfsWrite');
    case 'bgFetch':
      return perm.pattern
        ? t('chat.permission.perm.bgFetchPattern', [perm.pattern])
        : t('chat.permission.perm.bgFetchAny');
    case 'chrome': {
      // parsePermission 只校验 token **形状**，不查白名单成员资格——形状合法的
      // `chrome.foo` / 继承名 `chrome.toString` 都能走到这里。hasOwnProperty 同时
      // 完成两件事：区分「已配文案的 namespace」与 fallback，并挡掉继承属性脏数据。
      if (Object.prototype.hasOwnProperty.call(CHROME_NS_I18N, perm.namespace)) {
        return t(CHROME_NS_I18N[perm.namespace as keyof typeof CHROME_API_WHITELIST]);
      }
      return t('chat.permission.perm.chromeFallback', [perm.namespace]);
    }
    default:
      return assertNever(perm);
  }
}

// ─── 给 LLM 的阻断 reason（LLM-facing，硬编码英文，不进 i18n）───

/** 用户明确点「拒绝」时回给 LLM 的 error tool result 文本。 */
const PERMISSION_DENIED_REASON =
  'The user explicitly denied permission for this action. Do not retry the same call; ' +
  'consider an alternative approach or ask the user how to proceed.';

/** 用户未授权、直接发了新消息时回给 LLM 的 error tool result 文本。 */
const PERMISSION_DISMISSED_REASON =
  'The user did not grant permission and sent a new instruction instead. ' +
  'Abandon this call and handle the new message.';

// ─── 通用门禁 ───

/**
 * 一个工具的授权策略。每个需要执行前授权的工具实现并导出一个 `ToolGate`，
 * 注册进 `createPermissionGate` 的数组。policy 自己掌握「读什么、查哪份授权、
 * 怎么持久化」，对通用门禁不透明。
 */
interface ToolGate {
  /** 该 gate 拦截的工具名，对齐 `AgentTool.name` / `toolCall.name`。 */
  toolName: string;
  /** 会话绑定的工具可提供工作区身份。 */
  sessionId?: string;
  /**
   * 执行前检查。`needsGrant=false` 直接放行（无需授权或已授权）；
   * `needsGrant=true` 时必须附带要展示给用户的 `request`（仅含 title /
   * permissions 这类展示字段；调用身份由通用门禁从 context 补全）。
   * check 自己负责读取已有授权（grant）并判定是否仍然有效。
   */
  check(
    args: unknown,
    toolCallId: string,
    messages?: BeforeToolCallContext['context']['messages'],
  ): Promise<{ needsGrant: boolean; request?: PermissionRequestDetails }>;
  /** 使用实际运行快照分类。此路径不能读取旧的持久化授权。 */
  classify?(
    args: unknown,
    toolCallId: string,
    messages: BeforeToolCallContext['context']['messages'],
    signal?: AbortSignal,
  ): Promise<ApprovalAction>;
  /** 用户选「始终允许」时持久化授权。`once` / `denied` / `dismissed` 不调用。 */
  persistGrant?(args: unknown, toolCallId: string): Promise<void>;
  /** 审批落地与执行前复核前置条件（如开关 / 只读模式是否变更）；不满足时抛错以阻止持久化过期授权与执行。 */
  revalidate?(toolCallId: string, signal?: AbortSignal): Promise<void>;
  /** 将已获授权的调用与本次执行绑定，包括复用已有授权的调用。 */
  approveExecution?(toolCallId: string, signal?: AbortSignal, authorize?: AuthorizeAction): void;
  /** 授权未放行时清理由 check 为该次调用保留的临时状态。 */
  discard?(toolCallId: string): void;
}

/**
 * 向用户征求一次授权决策。由编排层（session-manager）注入：真正的实现会
 * 插入 permissionRequest 消息 → 广播 pending → await 用户在卡片上的点击 →
 * 回写消息 decision → 广播 resolved，最后把决策返回这里。必须 honor signal
 * （用户点停止 / 该会话被销毁时应尽快以某个终态结束）。
 */
type RequestDecisionFn = (
  request: PermissionRequest,
  signal?: AbortSignal,
  saveGrant?: () => Promise<void>,
  tabId?: number,
  documentId?: string,
) => Promise<PermissionDecision>;

/** 已绑定到当前轮和工具调用的审批入口，用于执行中发现的受控动作。 */
type AuthorizeAction = (action: ApprovalAction, signal?: AbortSignal, scope?: readonly unknown[]) => Promise<void>;

interface ConversationApprovalGrants {
  has(key: string): Promise<boolean>;
  add(key: string): Promise<void>;
}

async function conversationGrantKey(identity: readonly unknown[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(identity));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** `beforeToolCall` 钩子签名（pi-agent-core 约定）。 */
type BeforeToolCallHook = (
  context: BeforeToolCallContext,
  signal?: AbortSignal,
) => Promise<BeforeToolCallResult | undefined>;

/**
 * 构造一个 `beforeToolCall` 钩子函数。pi-agent-core 在「工具参数已校验、
 * execute() 之前」调用它；返回 `{ block: true, reason }` 阻止执行并向 LLM
 * 回一条 error tool result，返回 `undefined` 放行。
 *
 * 当前策略覆盖全部工具；省略策略回调时保留旧工具 gate 行为。
 * 所有审批请求串行化，包含并行工具执行时发现的动作。
 */
function createPermissionGate(
  gates: ToolGate[],
  requestDecision: RequestDecisionFn,
  getPolicy?: () => ApprovalPolicy,
  sessionId?: string,
  conversationGrants?: ConversationApprovalGrants,
): BeforeToolCallHook {
  const byName = new Map(gates.map((g) => [g.toolName, g]));
  const workspaceSessionId = sessionId ?? gates.find(gate => gate.sessionId)?.sessionId;

  let pending: Promise<unknown> = Promise.resolve();
  const ephemeralGrants = new Set<string>();

  return async (context, signal) => {
    const { id: toolCallId, name: toolName } = context.toolCall;
    const gate = byName.get(context.toolCall.name);
    if (getPolicy) {
      // 每次审批决策都实时读取档位：运行中切换档位后，排队中的并行调用与嵌套动作也按新档位判定。
      const currentPolicy = () => normalizeApprovalPolicy(getPolicy());
      const policy = currentPolicy();
      const decide = async (action: ApprovalAction, scope: readonly unknown[], requestSignal?: AbortSignal,
        revalidateBeforeGrant?: () => Promise<void>, documentId?: string) => {
        requestSignal?.throwIfAborted();
        if (action.kind === 'blocked') return action.reason;
        if (!requiresApproval(action, currentPolicy())) return undefined;

        const decision = pending.then(async () => {
          requestSignal?.throwIfAborted();
          if (!requiresApproval(action, currentPolicy())) return 'once';
          const exactKey = await conversationGrantKey([toolName, action.kind, action.title, action.permissions, scope]);
          // 顶层操作的「总是允许」在本会话内复用：工具显式声明 conversationScope 时按其范围复用；
          // 未声明时按审批卡展示的同一操作（标题已含目标，如路径 / 站点 / 标签页 / 方法）复用，
          // 避免同一张卡换个参数就重复弹出，同时不把授权扩散到不同目标。嵌套动作仍按精确身份匹配。
          const declaredScope = scope[0] === 'tool' ? action.conversationScope : undefined;
          const reusableScope = scope[0] === 'tool' ? (declaredScope ?? ['same-action', action.title]) : undefined;
          const pageInteraction = !!declaredScope && action.conversationFamily === 'page-interaction';
          const scopedKey = (kind: typeof action.kind) =>
            conversationGrantKey(['conversation-scope', toolName, kind, action.permissions, reusableScope]);
          const key = pageInteraction
            ? await conversationGrantKey(['conversation-family', 'page-interaction'])
            : reusableScope ? await scopedKey(action.kind) : exactKey;
          const hasGrant = async (grant: string) =>
            conversationGrants ? conversationGrants.has(grant) : ephemeralGrants.has(grant);
          if (await hasGrant(key) || key !== exactKey && await hasGrant(exactKey)) return 'once';
          if (pageInteraction) {
            const previousTargetKey = await conversationGrantKey(['conversation-scope', TOOL_INTERACT, 'manual', ['page.executeJs'], reusableScope]);
            if (await hasGrant(previousTargetKey)) return 'once';
          }
          if (pageInteraction && await hasGrant(await scopedKey(action.kind))) return 'once';
          requestSignal?.throwIfAborted();
          const request: PermissionRequest = {
            toolCallId,
            toolName,
            title: action.title,
            permissions: action.permissions,
            requestId: crypto.randomUUID(),
            ...(action.sourceCode !== undefined ? { sourceCode: action.sourceCode } : {}),
            allowAlways: true,
            alwaysInConversation: true,
            ...(declaredScope ? { alwaysScope: pageInteraction ? 'page-interaction' : 'related' } : {}),
          };
          const validateGrant = async () => {
            await revalidateBeforeGrant?.();
            requestSignal?.throwIfAborted();
          };
          const tabId = pageTarget(toolName, context.args, context.context.tools);
          if (conversationGrants) {
            return requestDecision(request, requestSignal, async () => {
              await validateGrant();
              await conversationGrants.add(key);
            }, tabId, documentId);
          }
          const response = tabId === undefined
            ? await requestDecision(request, requestSignal)
            : await requestDecision(request, requestSignal, undefined, tabId, documentId);
          requestSignal?.throwIfAborted();
          if (response === 'always') {
            await validateGrant();
            ephemeralGrants.add(key);
          }
          return response;
        });
        pending = decision.catch(() => undefined);
        const response = await decision;
        requestSignal?.throwIfAborted();
        if (response === 'once' || response === 'always') return undefined;
        return response === 'dismissed' ? PERMISSION_DISMISSED_REASON : PERMISSION_DENIED_REASON;
      };

      try {
        signal?.throwIfAborted();
        const signature = JSON.stringify(context.args);
        const approval = gate?.classify
          ? {
            action: await gate.classify(context.args, toolCallId, context.context.messages, signal),
            revalidate: gate.revalidate ? () => gate.revalidate!(toolCallId, signal) : undefined,
          }
          : await classifyToolCall(context, workspaceSessionId, policy);
        const invocation = approval.action.kind === 'blocked'
          ? [signature]
          : approval.action.grantScope ?? [signature];
        const reason = await decide(approval.action, ['tool', invocation], signal, approval.revalidate, approval.documentId);
        if (reason !== undefined) {
          gate?.discard?.(toolCallId);
          return { block: true, reason };
        }
        await approval.revalidate?.();
        if (signature !== JSON.stringify(context.args)) {
          throw new Error('Tool arguments changed during approval. Request permission again.');
        }
        signal?.throwIfAborted();
        const authorize: AuthorizeAction = async (nestedAction, nestedSignal = signal, scope) => {
          const reason = await decide(nestedAction, ['nested', invocation, scope ?? [toolCallId]], nestedSignal);
          if (reason !== undefined) throw new Error(reason);
        };
        gate?.approveExecution?.(toolCallId, signal, authorize);
        bindToolApproval(toolCallId, context.args, authorize, approval, signal);
        return undefined;
      } catch (err) {
        gate?.discard?.(toolCallId);
        if (signal?.aborted) throw err;
        return { block: true, reason: err instanceof Error ? err.message : 'Tool approval preflight failed.' };
      }
    }

    if (!gate) return undefined;

    try {
      const { needsGrant, request: details } = await gate.check(context.args, toolCallId, context.context.messages);
      let decision: PermissionDecision = 'once';
      if (needsGrant) {
        if (!details) {
          throw new Error(
            `Permission gate for "${context.toolCall.name}" reported needsGrant but returned no request.`,
          );
        }
        decision = await requestDecision({
          ...details,
          toolCallId,
          toolName: context.toolCall.name,
        }, signal);
      }

      signal?.throwIfAborted();
      if (decision === 'always' && details?.allowAlways !== false && gate.persistGrant) {
        await gate.revalidate?.(toolCallId, signal);
        await gate.persistGrant(context.args, toolCallId);
      } else if (decision !== 'once') {
        gate.discard?.(toolCallId);
        return {
          block: true,
          reason: decision === 'dismissed' ? PERMISSION_DISMISSED_REASON : PERMISSION_DENIED_REASON,
        };
      }

      signal?.throwIfAborted();
      await gate.revalidate?.(toolCallId, signal);
      gate.approveExecution?.(toolCallId, signal);
      return undefined;
    } catch (err) {
      gate.discard?.(toolCallId);
      throw err;
    }
  };
}

// ─── Public API ───

export type {
  PermissionDecision,
  PermissionRequest,
  PermissionRequestDetails,
  PermissionRequestMessage,
  PermissionRequestEntryData,
  PermissionDecisionEntryData,
  RequestDecisionFn,
  BeforeToolCallHook,
  ToolGate,
  AuthorizeAction,
};

export {
  // permissionRequest 自定义消息
  createPermissionRequestMessage,
  isPermissionRequest,
  // 会话树持久化契约
  PERMISSION_REQUEST_CUSTOM_TYPE,
  PERMISSION_DECISION_CUSTOM_TYPE,
  // 权限说明
  describePermission,
  // LLM-facing 阻断 reason
  PERMISSION_DENIED_REASON,
  PERMISSION_DISMISSED_REASON,
  // 通用门禁
  createPermissionGate,
};
