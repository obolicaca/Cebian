import type { SelectionTranslation, SelectionSource } from './selection-translation';

// 页面交互（悬浮球 + 划词工具条）跨上下文消息契约。
//
// 页面生效范围（PageScope）的形状与判定住在同目录的 match.ts——它同时服务悬浮球 /
// 工具条的设置与单个动作的配置，不专属于动作。
//
// 内容脚本 / 侧边栏 ↔ background 走独立于 AGENT_PORT 的一次性 runtime 消息通道。
// 这里只放「与执行上下文无关」的消息形状与守卫，供三边共享。

import type { PageScope } from './match';
import { hasForbiddenPathSegment, normalizePath, vfsFileUrl } from '@/lib/persistence/vfs-paths';
import type { QuoteSource } from '@/lib/agent/quote-tokens';

/** 页面交互 runtime 消息的统一 kind 标记（区分于 recorder 等其它 runtime 消息）。 */
export const PAGE_ACTION_KIND = 'cebian_page_action';
export const BALL_TASK_PORT = 'ball-task-status';
export const PAGE_QUOTE_KEY_PREFIX = 'cebian.pageQuote.';
export const SEARCH_NO_RESULTS = 'page-search-no-results';
export const SEARCH_NOT_CONFIGURED = 'page-search-not-configured';
export const SEARCH_BLOCKED = 'page-search-blocked';
export const SEARCH_FAILED = 'page-search-failed';

/**
 * 内容脚本 / 侧边栏 → background 的消息：
 * - `toggle_sidepanel`：内容脚本点击悬浮球，请求 toggle 发起窗口的侧边栏（windowId
 *   由 background 从 `sender.tab` 读取）
 * - `sidepanel_present` / `sidepanel_gone`：侧边栏上报自身开启态，供 background 同步
 *   维护「哪些窗口的侧边栏开着」，让 toggle 能同步决策（保住打开侧边栏所需的用户手势）
 */
export type PageActionMessage =
  | { kind: typeof PAGE_ACTION_KIND; type: 'toggle_sidepanel' }
  | { kind: typeof PAGE_ACTION_KIND; type: 'sidepanel_present'; windowId: number }
  | { kind: typeof PAGE_ACTION_KIND; type: 'sidepanel_gone'; windowId: number }
  | { kind: typeof PAGE_ACTION_KIND; type: 'continue_selection_chat'; sessionId: string }
  | { kind: typeof PAGE_ACTION_KIND; type: 'present' }
  | { kind: typeof PAGE_ACTION_KIND; type: 'open_search_engine'; text: string }
  | {
      kind: typeof PAGE_ACTION_KIND; type: 'quote_selection'; text: string; requestId: string; editable?: boolean;
      /** VFS 页划词时携带：引用胶囊带上文件路径与标题，让模型知道改哪个文件。 */
      source?: VfsSelectionSource;
      /** VFS 页当前地址（含文件 hash）。页内 hash 路由不更新 sender.url，须显式声明。 */
      pageUrl?: string;
    }
  | {
      kind: typeof PAGE_ACTION_KIND; type: 'favorite_selection'; text: string; markdown?: string; title: string;
      /** VFS 页划词收藏时携带：收藏记 vfs 来源（须与发起页 hash 一致，manager 校验）。 */
      vfsPath?: string;
      /** VFS 页当前地址（含文件 hash）。页内 hash 路由不更新 sender.url，须显式声明。 */
      pageUrl?: string;
    }
  | {
      kind: typeof PAGE_ACTION_KIND;
      type: 'continue_in_sidepanel';
      actionId: PageActionId;
      text: string;
      result: string;
    };

/** background → 侧边栏的「自关」指令。Chrome 无 sidePanel.close API，只能让目标窗口的
 *  侧边栏自己 `window.close()`；windowId 用于多窗口时精确命中。 */
export const CLOSE_SIDEPANEL_KIND = 'cebian_close_sidepanel';
export const CHECK_SIDEPANEL_KIND = 'cebian_check_sidepanel';
export const OPEN_SIDEPANEL_SESSION_KIND = 'cebian_open_sidepanel_session';

export function isOpenSidePanelSessionMessage(m: unknown): m is {
  kind: typeof OPEN_SIDEPANEL_SESSION_KIND; windowId: number; sessionId: string;
} {
  if (typeof m !== 'object' || m === null) return false;
  const message = m as Record<string, unknown>;
  return message.kind === OPEN_SIDEPANEL_SESSION_KIND &&
    typeof message.windowId === 'number' && typeof message.sessionId === 'string';
}

export function isCheckSidePanelMessage(m: unknown): m is { kind: typeof CHECK_SIDEPANEL_KIND; windowId: number } {
  return typeof m === 'object' && m !== null &&
    (m as { kind?: unknown }).kind === CHECK_SIDEPANEL_KIND &&
    typeof (m as { windowId?: unknown }).windowId === 'number';
}

export interface CloseSidePanelMessage {
  kind: typeof CLOSE_SIDEPANEL_KIND;
  windowId: number;
}

export function isCloseSidePanelMessage(m: unknown): m is CloseSidePanelMessage {
  return (
    typeof m === 'object' &&
    m !== null &&
    (m as { kind?: unknown }).kind === CLOSE_SIDEPANEL_KIND &&
    typeof (m as { windowId?: unknown }).windowId === 'number'
  );
}

export function isPageActionMessage(m: unknown): m is PageActionMessage {
  if (typeof m !== 'object' || m === null) return false;
  const r = m as Record<string, unknown>;
  if (r.kind !== PAGE_ACTION_KIND) return false;
  if (r.type === 'toggle_sidepanel' || r.type === 'present') return true;
  if (r.type === 'continue_selection_chat') return typeof r.sessionId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(r.sessionId);
  if (r.type === 'open_search_engine') return typeof r.text === 'string' && !!r.text.trim() && r.text.length <= 20_000;
  if (r.type === 'favorite_selection') return typeof r.text === 'string' && !!r.text.trim()
    && typeof r.title === 'string' && (r.markdown === undefined || typeof r.markdown === 'string')
    && (r.vfsPath === undefined || isVfsSelectionPath(r.vfsPath))
    && (r.pageUrl === undefined || (typeof r.pageUrl === 'string' && r.pageUrl.length <= 2048));
  if (r.type === 'quote_selection') return typeof r.text === 'string' && !!r.text.trim() && r.text.length <= 20_000
    && (r.editable === undefined || typeof r.editable === 'boolean')
    && typeof r.requestId === 'string' && /^[0-9a-f-]{36}$/.test(r.requestId)
    && (r.source === undefined || isVfsQuoteSource(r.source))
    && (r.pageUrl === undefined || (typeof r.pageUrl === 'string' && r.pageUrl.length <= 2048));
  if (r.type === 'sidepanel_present' || r.type === 'sidepanel_gone') {
    return typeof r.windowId === 'number';
  }
  if (r.type === 'continue_in_sidepanel') {
    return (
      isPageActionId(r.actionId) &&
      typeof r.text === 'string' &&
      typeof r.result === 'string'
    );
  }
  return false;
}

/** VFS 划词消息里的路径守卫：绝对、非根、无 NUL / 原型链污染段。 */
function isVfsSelectionPath(path: unknown): path is string {
  return typeof path === 'string' && path.startsWith('/') && path !== '/'
    && !path.includes('\0') && !hasForbiddenPathSegment(path);
}

/** VFS 划词来源：文件标题 + 绝对路径（消息 wire 形状，三端共用）。 */
export interface VfsSelectionSource {
  title: string;
  path: string;
}

/** VFS 引用来源守卫：非空标题 + 合法路径。 */
function isVfsQuoteSource(value: unknown): value is VfsSelectionSource {
  if (typeof value !== 'object' || value === null) return false;
  const source = value as Record<string, unknown>;
  return typeof source.title === 'string' && !!source.title.trim() && isVfsSelectionPath(source.path);
}

/**
 * 已校验的 VFS 来源 → 引用胶囊的 source（url 用 VFS 预览地址，收藏 / 历史里可回跳）。
 * 形状合法但路径非法（相对 / 根 / 污染段）返回 undefined；manager 与 runner 共用这一判定。
 */
export function vfsQuoteSourceFromSelection(source: unknown): QuoteSource | undefined {
  if (!isVfsQuoteSource(source)) return undefined;
  const url = vfsFileUrl(normalizePath(source.path));
  return url ? { title: source.title, url } : undefined;
}

/** background → 内容脚本的「抑制页面 UI」指令（录制进行中）。发往被观察的录制 tab，
 *  让悬浮球 / 工具条隐藏，避免误点击与噪声。（取词 picker 由内容脚本自行观察 DOM。） */
export const SUPPRESS_KIND = 'cebian_page_action_suppress';

export interface SuppressMessage {
  kind: typeof SUPPRESS_KIND;
  on: boolean;
}

export function isSuppressMessage(m: unknown): m is SuppressMessage {
  return (
    typeof m === 'object' &&
    m !== null &&
    (m as { kind?: unknown }).kind === SUPPRESS_KIND &&
    typeof (m as { on?: unknown }).on === 'boolean'
  );
}

// ─── 划词动作（翻译 / 解释）流式契约 ───

/**
 * 内置动作 id 的单一真理源：类型由数组推导，守卫复用同一数组，注册表用
 * `satisfies Record<BuiltinPageActionId, …>` 保持穷尽——三处不会各自漂移。
 * 数组顺序即工具条上内置动作的缺省顺序。
 *
 * 内置动作的缺省提示词定义在 i18n 文案里（见 lib/page-actions/actions.ts），用户可通过
 * overlay 覆盖；未覆盖时随界面语言使用本地化默认值。
 */
export const BUILTIN_PAGE_ACTION_IDS = ['explain', 'translate', 'summarize', 'quote', 'search', 'chat'] as const;

export type BuiltinPageActionId = (typeof BUILTIN_PAGE_ACTION_IDS)[number];

export function isBuiltinPageActionId(v: unknown): v is BuiltinPageActionId {
  return typeof v === 'string' && (BUILTIN_PAGE_ACTION_IDS as readonly string[]).includes(v);
}

/**
 * 动作 id：内置固定字面量，或用户自定义动作的 `custom-<hex>`。类型放宽成 string
 * （用户数据里的 id 搬不进字面量联合），但**格式**仍是收紧的白名单——见
 * `isPageActionId`。「这个 id 有没有对应定义」另由 background 查表时诚实报错。
 */
export type PageActionId = string;

/** 自定义动作 id 的形态；与 `newCustomPageActionId` 是同一约定的两面，必须同步改。 */
const CUSTOM_PAGE_ACTION_ID_RE = /^custom-[a-z0-9]{8,}$/;

/** 生成一个自定义动作 id。创建时调用一次，之后永不变（order / overlay 按它索引）。 */
export function newCustomPageActionId(): string {
  return `custom-${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/**
 * id 格式校验。只认内置 id 与 `custom-<hex>`，故 `__proto__` / `constructor` 这类
 * 原型键不可能通过——它们曾能绕过「查得到定义」那道防线（注册表按 id 索引普通对象），
 * 在这里就地挡住比依赖每个查表点自己防御更可靠。
 */
export function isPageActionId(v: unknown): v is PageActionId {
  if (typeof v !== 'string') return false;
  return isBuiltinPageActionId(v) || CUSTOM_PAGE_ACTION_ID_RE.test(v);
}

// ─── 划词动作配置（用户可配置层） ───

/**
 * 用户自定义划词动作。`systemPrompt` 是模板，支持 `{{变量}}`（见
 * lib/ai-config/template.ts 的环境变量表）；user turn 固定为选中文本，与内置动作
 * 保持同一架构，「在侧边栏继续」固化的历史才读起来自然。
 */
export interface CustomPageAction {
  /** `custom-<随机串>`，创建时生成后永不改（order / overlay 都按它索引）。 */
  id: string;
  /** 按钮文本。用户原样输入，不走 i18n。 */
  label: string;
  /** 是否显示在工具条上。缺省 = true（与内置动作的 overlay 同语义，设置里共用一列开关）。 */
  enabled?: boolean;
  /** system 提示词模板。 */
  systemPrompt: string;
  /** 页面生效范围；缺省 = 不限制（所有页面）。 */
  pages?: PageScope;
  /** 输出后处理脚本：定义一个完整的 `transform(text, vars)` 函数；缺省 = 不做后处理。 */
  transform?: string;
}

/** 内置动作的用户覆盖层。字段缺省即「用默认」，不写就是没改过。 */
export interface BuiltinActionOverlay {
  translation?: SelectionTranslation;
  /** 是否显示在工具条上。缺省 = true。 */
  enabled?: boolean;
  /** 旧版本的按钮文本覆盖，仅兼容读取，运行时忽略。 */
  label?: string;
  /** 覆盖 system 提示词模板；缺省 / 空串 = 回落 i18n 默认提示词。 */
  systemPrompt?: string;
  /** 页面生效范围；缺省 = 不限制（所有页面）。 */
  pages?: PageScope;
  /** 输出后处理脚本；缺省 = 不做后处理。 */
  transform?: string;
}

/**
 * 编辑中的动作（设置页表单的形状）。内置与自定义共用一份表单，`kind` 只决定写回配置时
 * 落到 overlay 还是 custom 数组。内置的空 prompt 即「使用本地化默认值」，页面范围两个
 * 列表都空即「不限制」，写回时都会被省略。
 */
export interface PageActionDraft {
  translation?: SelectionTranslation;
  id: string;
  kind: 'builtin' | 'custom';
  label: string;
  systemPrompt: string;
  /** 内置动作是否显式覆盖 system prompt；缺省时按内容与默认值比较 */
  systemPromptOverridden?: boolean;
  pages: PageScope;
  transform: string;
}

/** 划词动作的全量配置。 */
export interface PageActionsConfig {
  /** 内置动作覆盖层，按内置 id 索引。 */
  builtin: Partial<Record<BuiltinPageActionId, BuiltinActionOverlay>>;
  /** 用户自定义动作。 */
  custom: CustomPageAction[];
  /** 工具条按钮顺序（内置 + 自定义 id 混排）；缺省 / 未列出的按内置在前、自定义按数组序补在后。 */
  order?: string[];
}

/** 划词动作的流式端口名（独立于 AGENT_PORT）。 */
export const PAGE_ACTION_PORT = 'cebian-page-action';
export const NO_PAGE_ACTION_MODEL = 'page-action-no-model';
export const PAGE_ACTION_MODEL_ACCESS_DENIED = 'page-action-model-access-denied';

/**
 * 内容脚本 → background 的动作请求（经 PAGE_ACTION_PORT 端口发送）。只带原始素材，
 * 由 background 侧按 actionId 查定义，并把 params 与运行时环境变量合并后渲染提示词。
 * `params` 泛化预留给将来的自定义动作参数。
 */
export interface PageActionRequest {
  translationSource?: SelectionSource;
  localTranslation?: string;
  actionId: PageActionId;
  text: string;
  params: Record<string, unknown>;
  /** VFS 页当前地址（含文件 hash）。页内 hash 路由不更新 port.sender.url，须显式声明。 */
  pageUrl?: string;
}

/**
 * background → 内容脚本的流式回传（同一端口）。
 *
 * `done` 上的 transform 结果只能在全文生成完后才有，且三种结局互斥（建模成联合，
 * 避免「两个字段同时出现时该信谁」这种协议歧义）：
 * - 都不带：动作没配 transform，展示原始输出
 * - `transformed`：用它替换展示与复制内容（原始输出仍用于「在侧边栏继续」的固化）
 * - `transformError`：脚本执行失败，展示降级为原文 + 提示
 */
/**
 * 一次动作跑完后的收尾结局：输出后处理（transform）的三种互斥结果。`done` 消息、
 * background 侧 runner 的返回值、内容脚本的 onDone 回调共用这一个类型，避免同一
 * 概念在三处各写一份、其中一处又把互斥约束放宽。
 */
export type PageActionOutcome =
  | { transformed?: undefined; transformError?: undefined }
  | { transformed: string; transformError?: undefined }
  | { transformed?: undefined; transformError: string };

export type PageActionStreamMessage =
  | { type: 'translationModel'; name: string }
  | { type: 'chunk'; delta: string }
  | { type: 'sources'; sources: PageSearchSource[] }
  | { type: 'done'; transformed?: undefined; transformError?: undefined }
  | { type: 'done'; transformed: string; transformError?: undefined }
  | { type: 'done'; transformed?: undefined; transformError: string }
  | { type: 'error'; message?: string };

export interface PageSearchSource {
  title: string;
  url: string;
}

export function isPageActionRequest(m: unknown): m is PageActionRequest {
  if (typeof m !== 'object' || m === null) return false;
  const r = m as Record<string, unknown>;
  return (
    isPageActionId(r.actionId) &&
    typeof r.text === 'string' &&
    typeof r.params === 'object' &&
    r.params !== null &&
    (r.pageUrl === undefined || (typeof r.pageUrl === 'string' && r.pageUrl.length <= 2048))
  );
}

export function isPageActionStreamMessage(m: unknown): m is PageActionStreamMessage {
  if (typeof m !== 'object' || m === null) return false;
  const r = m as Record<string, unknown>;
  if (r.type === 'translationModel') return typeof r.name === 'string';
  if (r.type === 'chunk') return typeof r.delta === 'string';
  if (r.type === 'sources') return Array.isArray(r.sources) && r.sources.every((source) =>
    typeof source?.title === 'string' && typeof source.url === 'string' && /^https?:\/\//i.test(source.url));
  if (r.type === 'done') {
    // 两个字段互斥：同时出现视为非法消息，不让歧义流进展示层。
    if (r.transformed !== undefined && r.transformError !== undefined) return false;
    return (
      (r.transformed === undefined || typeof r.transformed === 'string') &&
      (r.transformError === undefined || typeof r.transformError === 'string')
    );
  }
  if (r.type === 'error') return r.message === undefined || typeof r.message === 'string';
  return false;
}
