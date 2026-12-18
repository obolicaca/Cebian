import { resolveBall, type BallOptions } from '@/lib/page-actions/ball';
import type { TaskPage } from '@/lib/tasks/types';
import type { OnceTask } from '@/lib/tasks/once';
import { storage } from '#imports';
import type { ThinkingLevel, ThinkingLevelMap } from '@/lib/providers/thinking-levels';
// 划词动作配置与页面范围的形状归属其概念（lib/page-actions），这里只声明持久化位置。
import type { PageActionsConfig } from '@/lib/page-actions/types';
import { resolvePageScope, type PageScope } from '@/lib/page-actions/match';
import type { SearchEnginesConfig } from '@/lib/search/types';
import { DEFAULT_RECORDER_OPTIONS } from '@/lib/recorder/constants';
import type { RecorderOptions } from '@/lib/recorder/types';
import type { LanguagePreference } from '@/lib/i18n/locales';
import type { WorkspaceLayoutState } from '@/entrypoints/sidepanel/workspace-layout';

// ─── Provider credential types ───

export interface ApiKeyCredential {
  authType: 'apiKey';
  apiKey: string;
  verified: boolean;
  /** 模型目录属于当前密钥，随凭据替换或删除。 */
  discoveredModels?: CustomModelDef[];
}

export interface OAuthCredential {
  authType: 'oauth';
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  verified: boolean;
  extra?: Record<string, unknown>;
}

export type ProviderCredential = ApiKeyCredential | OAuthCredential;

export type ProviderCredentials = Record<string, ProviderCredential>;

// ─── Model identity ───

/** 一个模型的轻量身份标识（provider key + modelId），可解析成 pi-ai 的运行时
 *  `Model`。既用于全局「新对话默认模型」存储项 `lastSelectedModel`，也用于会话行 /
 *  prompt 携带的「本次所用模型」。 */
export interface ModelIdentity {
  provider: string;
  modelId: string;
}

// ─── Custom providers (OpenAI-compatible) ───

export interface CustomModelDef {
  modelId: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  capabilityOverrides?: { reasoning?: true; image?: true };
  /** 模型是否支持图片输入（多模态/VLM）。缺省视为 false（纯文本）。 */
  image?: boolean;
  /**
   * 模型是否支持工具调用（function calling）。缺省视为 true；只支持对话的模型设为 false，
   * 请求便不携带工具（#83）。Magpie 模型可继承目录声明的工具能力。
   */
  toolCalling?: boolean;
  /** null 表示用户已清空该字段，使用默认值。 */
  contextWindow?: number | null;
  maxTokens?: number | null;
}

export interface CustomProviderConfig {
  id: string;
  name: string;
  baseUrl: string;
  magpieProtocol?: import('@/lib/providers/magpie').MagpieProtocol;
  protocol?: import('@/lib/providers/magpie').MagpieProtocol;
  models: CustomModelDef[];
  /** 用户自定义请求头（可能含密钥，如 Authorization / api-key）；备份时整体视为密钥 */
  headers?: Record<string, string>;
}

// ─── MCP servers ───

/**
 * Authentication strategy for an MCP server.
 * v1 only ships `none` and `bearer`. The discriminated union leaves room for
 * `oauth2` (using lib/providers/oauth/ + entrypoints/background/providers/oauth-refresh.ts) and
 * `custom` without breaking existing records.
 */
export type MCPAuthConfig =
  | { type: 'none' }
  | { type: 'bearer'; token: string };

/**
 * Transport descriptor. v1 supports Streamable HTTP and SSE only —
 * stdio is intentionally excluded (Chrome extension cannot spawn processes).
 *
 * Names match the MCP spec / SDK class names (`StreamableHTTPClientTransport`,
 * `SSEClientTransport`) so users / docs / code share one vocabulary.
 */
export interface MCPTransportConfig {
  type: 'streamable-http' | 'sse';
  url: string;
  /** Static request headers. Dynamic auth tokens belong in `auth`, not here. */
  headers?: Record<string, string>;
}

/**
 * Persistent user-facing configuration for one MCP server.
 *
 * Runtime state (active connection, tool-list cache, rate-limiter counters,
 * circuit-breaker state) lives in background SW memory, NOT in this record.
 * Sensitive runtime tokens (e.g. OAuth refresh) will live in a separate
 * `mcpServerRuntime` storage item when we add OAuth.
 */
export interface MCPServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  transport: MCPTransportConfig;
  auth: MCPAuthConfig;
  /** Schema version for forward-compatible migrations. */
  schemaVersion: 1;
  /** 显式暂存的 Bearer 配置。补齐前始终停用，保留用户补齐后的连接选择。 */
  pendingSetup?: { enableOnCompletion: boolean };
  /** Local connection generation; never derived from the endpoint or credentials. */
  catalogVersion?: string;
  createdAt: number;
  updatedAt: number;
}

export { mcpServers } from '@/lib/mcp/catalog-storage';

// ─── Thinking level ───

export type { ThinkingLevel };

// ─── Storage items (WXT defineItem) ───

export const pythonAlwaysAllow = storage.defineItem<boolean>(
  'local:pythonAlwaysAllow',
  { fallback: false },
);

export const providerCredentials = storage.defineItem<ProviderCredentials>(
  'local:providerCredentials',
  { fallback: {} },
);

export const lastSelectedModel = storage.defineItem<ModelIdentity | null>(
  'local:activeModel',
  { fallback: null },
);

/** 上下文压缩（摘要）专用模型。`null` = 跟随对话主模型（默认）。配置一个更小更省
 *  的模型，可让后台压缩调用不必动用昂贵的主模型；解析失败时后台静默回退主模型。 */
export const compactionModel = storage.defineItem<ModelIdentity | null>(
  'local:compactionModel',
  { fallback: null },
);

/** 上下文压缩触发模式：`ask` 到达阈值时主动提醒用户确认，`auto` 到达阈值时静默自动压缩。 */
export type CompactionMode = 'ask' | 'auto';

/**
 * 上下文压缩的触发设置。压缩「用哪个模型」是另一个存储项（`compactionModel`，见上）——
 * 两者没有合并，因为 `local:compactionModel` 已是既有的持久化 key，改名会静默丢掉用户配置。
 *
 * - `enabled`：压缩总开关。关掉后对话超长会直接撞 provider 的上下文上限。
 * - `thresholdPercent`：上下文估算占模型窗口的百分比，超过即提醒（`ask`）或自动触发（`auto`）。
 * - `mode`：触发方式，默认 `'ask'`（80% 提醒用户确认，避免黑盒静默打断）。
 * - `hardLimitPercent`：强制安全兜底阈值（默认 92%），`ask` 模式下逼近上限时自动兜底防 400。
 * - `microCompaction`：是否开启 Layer 1 零成本水线微压缩（自动折叠过期工具输出与截图），默认 `true`。
 */
export interface CompactionSettings {
  enabled: boolean;
  /** 1–99 的整数，由 {@link resolveCompactionSettings} 保证。 */
  thresholdPercent: number;
  mode?: CompactionMode;
  hardLimitPercent?: number;
  microCompaction?: boolean;
}

/** 经 {@link resolveCompactionSettings} 归一化后的完整压缩设置（所有字段必有合法值）。 */
interface ResolvedCompactionSettings {
  enabled: boolean;
  thresholdPercent: number;
  mode: CompactionMode;
  hardLimitPercent: number;
  microCompaction: boolean;
}

const DEFAULT_COMPACTION: ResolvedCompactionSettings = {
  enabled: true,
  thresholdPercent: 80,
  mode: 'ask',
  hardLimitPercent: 92,
  microCompaction: true,
};
const MIN_THRESHOLD_PERCENT = 1;
const MAX_THRESHOLD_PERCENT = 99;
const MIN_HARD_LIMIT_GAP = 5;
const MAX_HARD_LIMIT_PERCENT = 98;

/**
 * 把任意来源的阈值收成 1–99 的整数；数字与「数字字符串」之外的一律退回默认。
 *
 * 不能直接 `Number(x)` 后判 `isFinite`：`Number(null)` / `Number('')` / `Number([])` 都是 0，
 * 会被当成合法输入夹到 1，于是「字段坏掉」静默变成「每轮都压缩」。
 */
function clampThresholdPercent(raw: unknown, fallback = DEFAULT_COMPACTION.thresholdPercent): number {
  const numeric =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(MAX_THRESHOLD_PERCENT, Math.max(MIN_THRESHOLD_PERCENT, Math.round(numeric)));
}

/**
 * 把强制兜底阈值收成合法整数：始终高于 `thresholdPercent` 至少 5 个百分点（高阈值时贴顶 99），
 * 防止手改配置让兜底线反超或低于提醒线。
 */
function clampHardLimitPercent(raw: unknown, thresholdPercent: number): number {
  const parsed = clampThresholdPercent(raw, DEFAULT_COMPACTION.hardLimitPercent);
  const minHard = Math.min(MAX_THRESHOLD_PERCENT, thresholdPercent + MIN_HARD_LIMIT_GAP);
  const maxHard = Math.max(MAX_HARD_LIMIT_PERCENT, minHard);
  return Math.min(maxHard, Math.max(minHard, parsed));
}

/**
 * 取规范的压缩设置：旧值缺字段时补默认（WXT fallback 只在 key 整体缺失时生效，同
 * `resolveAutoTitleSettings` 的理由），并把阈值夹回合法区间。
 *
 * 这里必须真的校验值域而不只是补缺，因为这个存储项参与备份恢复：恢复流程会把备份文件
 * 里的 JSON 原样写回，一个手改出来的 `120` 会让触发点超过窗口、压缩永不触发，直接退回
 * issue #72 的症状；`0` 或负数则每轮都压。设置页的滑杆范围只是展示区间，不能当防线。
 * 所有读取压缩设置的地方都走这里。
 */
export function resolveCompactionSettings(
  s: Partial<CompactionSettings> | null | undefined,
): ResolvedCompactionSettings {
  const thresholdPercent = clampThresholdPercent(s?.thresholdPercent);
  return {
    enabled: typeof s?.enabled === 'boolean' ? s.enabled : DEFAULT_COMPACTION.enabled,
    thresholdPercent,
    mode: s?.mode === 'auto' || s?.mode === 'ask' ? s.mode : DEFAULT_COMPACTION.mode,
    hardLimitPercent: clampHardLimitPercent(s?.hardLimitPercent, thresholdPercent),
    microCompaction:
      typeof s?.microCompaction === 'boolean' ? s.microCompaction : DEFAULT_COMPACTION.microCompaction,
  };
}

export const compactionSettings = storage.defineItem<CompactionSettings>(
  'local:compactionSettings',
  { fallback: { ...DEFAULT_COMPACTION } },
);

/** 自动生成会话标题：首轮结束后用一次短补全把「首句截断」换成简短标题。
 *  `model: null` = 跟随对话主模型（默认）。 */
export interface AutoTitleSettings {
  /** 总开关。默认开。 */
  enabled: boolean;
  /** 生成用模型；null 跟随对话主模型。解析失败时后台静默回退主模型。 */
  model: ModelIdentity | null;
}

const DEFAULT_AUTO_TITLE: AutoTitleSettings = { enabled: true, model: null };

/** 取规范的自动标题设置：旧值缺字段时补默认（WXT fallback 只在 key 整体缺失时生效，
 *  同 `resolveOrganizeSettings` 的理由）。所有读取自动标题设置的地方都走这里。 */
export function resolveAutoTitleSettings(s: Partial<AutoTitleSettings> | null | undefined): AutoTitleSettings {
  return {
    enabled: s?.enabled ?? DEFAULT_AUTO_TITLE.enabled,
    model: s?.model ?? DEFAULT_AUTO_TITLE.model,
  };
}

export const autoTitleSettings = storage.defineItem<AutoTitleSettings>(
  'local:autoTitleSettings',
  { fallback: { ...DEFAULT_AUTO_TITLE } },
);

/** A separate switch and model choice for suggested follow-up questions. */
export const resolveFollowUpSettings = resolveAutoTitleSettings;
export const followUpSettings = storage.defineItem<AutoTitleSettings>(
  'local:followUpSettings',
  { fallback: { enabled: true, model: null } },
);

/** 对话区字体预设；`custom` 表示使用用户选择的本机字体。 */
export type ChatFontPreset = 'default' | 'serif' | 'mono' | 'custom';
export const CHAT_LINK_STYLES = ['badge', 'soft', 'underline', 'outline'] as const;
export type ChatLinkStyle = typeof CHAT_LINK_STYLES[number];
export const DEFAULT_CHAT_LINK_STYLE: ChatLinkStyle = 'underline';
export const FILE_ICON_STYLES = ['minimal', 'shaded', 'solid', 'accent', 'layered', 'foldedAccent'] as const;
export type FileIconStyle = typeof FILE_ICON_STYLES[number];
export const DEFAULT_FILE_ICON_STYLE: FileIconStyle = 'layered';

/**
 * 对话区外观：只作用于对话阅读区（用户消息、AI 回复、思考过程、输入框），不缩放工具卡片、
 * 顶栏等界面框架。
 * - `fontScalePercent`：相对各处原始字号的百分比。100 = 各处保持原始字号；每处文字按
 *   自己的基准同比缩放，而不是统一成一个字号。
 * - `fontPreset`：字体预设；`custom` 时使用 `customFontName`（本机已安装字体名，找不到时浏览器
 *   自动回退系统字体）。切回预设时保留 `customFontName`，再切回 custom 不用重选。
 */
export interface ChatAppearance {
  /** 80–150 且为 5 的倍数，由 {@link resolveChatAppearance} 保证。 */
  fontScalePercent: number;
  fontPreset: ChatFontPreset;
  /** 已去首尾空白、截断到 {@link MAX_CUSTOM_FONT_NAME_LENGTH}（截断后再去尾部空白）。CSS 转义在渲染边界做。 */
  customFontName: string;
  linkStyle: ChatLinkStyle;
  fileIconStyle: FileIconStyle;
  showTaskRunningDots: boolean;
}

const DEFAULT_CHAT_APPEARANCE: ChatAppearance = {
  fontScalePercent: 100,
  fontPreset: 'default',
  customFontName: '',
  linkStyle: DEFAULT_CHAT_LINK_STYLE,
  fileIconStyle: DEFAULT_FILE_ICON_STYLE,
  showTaskRunningDots: true,
};
export const MIN_CHAT_FONT_SCALE_PERCENT = 80;
export const MAX_CHAT_FONT_SCALE_PERCENT = 150;
export const CHAT_FONT_SCALE_STEP = 5;
export const MAX_CUSTOM_FONT_NAME_LENGTH = 64;
const CHAT_FONT_PRESETS: readonly ChatFontPreset[] = ['default', 'serif', 'mono', 'custom'];

/**
 * 取规范的对话区外观：缺字段补默认（WXT fallback 只在 key 整体缺失时生效），并校验值域。
 * 该项参与备份恢复，恢复会把备份 JSON 原样写回，所以这里是防线，滑杆范围不是。
 * 所有读取对话区外观的地方都走这里。
 */
export function resolveChatAppearance(
  s: Partial<ChatAppearance> | null | undefined,
): ChatAppearance {
  // 只认有限数字：null / '' / 数组经 Number() 会变 0，被夹成最小值而不是退回默认
  const rawScale = s?.fontScalePercent;
  const fontScalePercent =
    typeof rawScale === 'number' && Number.isFinite(rawScale)
      ? Math.min(
          MAX_CHAT_FONT_SCALE_PERCENT,
          Math.max(
            MIN_CHAT_FONT_SCALE_PERCENT,
            Math.round(rawScale / CHAT_FONT_SCALE_STEP) * CHAT_FONT_SCALE_STEP,
          ),
        )
      : DEFAULT_CHAT_APPEARANCE.fontScalePercent;
  const fontPreset = CHAT_FONT_PRESETS.includes(s?.fontPreset as ChatFontPreset)
    ? (s!.fontPreset as ChatFontPreset)
    : DEFAULT_CHAT_APPEARANCE.fontPreset;
  const customFontName =
    typeof s?.customFontName === 'string'
      ? s.customFontName.trim().slice(0, MAX_CUSTOM_FONT_NAME_LENGTH).trimEnd()
      : DEFAULT_CHAT_APPEARANCE.customFontName;
  const linkStyle = CHAT_LINK_STYLES.find(style => style === s?.linkStyle) ?? DEFAULT_CHAT_LINK_STYLE;
  const fileIconStyle = FILE_ICON_STYLES.find(style => style === s?.fileIconStyle) ?? DEFAULT_FILE_ICON_STYLE;
  return { fontScalePercent, fontPreset, customFontName, linkStyle, fileIconStyle,
    showTaskRunningDots: s?.showTaskRunningDots !== false };
}

export const chatAppearance = storage.defineItem<ChatAppearance>(
  'local:chatAppearance',
  { fallback: { ...DEFAULT_CHAT_APPEARANCE } },
);

export const customProviders = storage.defineItem<CustomProviderConfig[]>(
  'local:customProviders',
  { fallback: [] },
);

export const lastSelectedThinkingLevel = storage.defineItem<ThinkingLevel>(
  'local:thinkingLevel',
  { fallback: 'medium' },
);

/**
 * 任务运行中发送消息的交付方式（对齐 Codex 的 follow-up behavior）：
 * - `queue`：排队，等当前任务正常跑完再作为新一轮发送；
 * - `steer`：插话，在下一个工具边界插入当前任务。
 */
export type FollowUpDelivery = 'queue' | 'steer';

export const showConversationPages = storage.defineItem<boolean>('local:showConversationPages', { fallback: true });

/** 任务运行中按 Enter 的默认交付方式；Shift+⌘/Ctrl+Enter 用另一种。 */
export const followUpDelivery = storage.defineItem<FollowUpDelivery>(
  'local:followUpDelivery',
  { fallback: 'queue' },
);

/**
 * 关闭侧边栏时对运行中普通对话任务的处理策略：
 * - `continue`（默认）：留在后台继续运行至完成；
 * - `abort`：立即中断无观众的普通对话任务（自动任务始终豁免）。
 */
export type SidePanelCloseBehavior = 'continue' | 'abort';

export function resolveSidePanelCloseBehavior(raw: unknown): SidePanelCloseBehavior {
  return raw === 'abort' ? 'abort' : 'continue';
}

export const sidepanelCloseBehavior = storage.defineItem<SidePanelCloseBehavior>(
  'local:sidepanelCloseBehavior',
  { fallback: 'continue' },
);

/** 录制选项（录操作 / 网络请求），记住上次的选择。 */
export const recorderOptions = storage.defineItem<RecorderOptions>(
  'local:recorderOptions',
  { fallback: { ...DEFAULT_RECORDER_OPTIONS } },
);

export type ThemePreference = 'dark' | 'light' | 'system';

export const themePreference = storage.defineItem<ThemePreference>(
  'local:theme',
  { fallback: 'system' },
);

/** 内置主题配色预设：经典默认、苹果黑白灰、护眼羊皮纸、磨砂玻璃、雾感石板蓝、鼠尾草灰绿。 */
export const THEME_PRESETS = ['classic', 'apple', 'parchment', 'frosted', 'slate', 'sage'] as const;
export type ThemePreset = typeof THEME_PRESETS[number];
export const DEFAULT_THEME_PRESET: ThemePreset = 'classic';

/** 校验并兜底已存储 / 导入的主题预设值，无效值统一回落经典默认。 */
export function resolveThemePreset(value: unknown): ThemePreset {
  return typeof value === 'string' && (THEME_PRESETS as readonly string[]).includes(value)
    ? (value as ThemePreset)
    : DEFAULT_THEME_PRESET;
}

export const themePresetPreference = storage.defineItem<ThemePreset>(
  'local:themePreset',
  { fallback: DEFAULT_THEME_PRESET },
);

/** 界面语言偏好：`system` = 跟随浏览器。语言清单归属 i18n 概念（lib/i18n/locales）。 */
export const languagePreference = storage.defineItem<LanguagePreference>(
  'local:language',
  { fallback: 'system' },
);

export const userInstructions = storage.defineItem<string>(
  'local:userInstructions',
  { fallback: '' },
);

/** Width of the file-tree panel inside FileWorkspace (Prompts / Skills sections). */
export const settingsFilePanelWidth = storage.defineItem<number>(
  'local:settingsFilePanelWidth',
  { fallback: 280 },
);

/**
 * Remembers the last-visited Settings section so reopening /settings lands where the user left off.
 * Stores a relative section path such as 'prompts' | 'providers' | 'skills' | ...
 */
export const lastSettingsSection = storage.defineItem<string>(
  'local:lastSettingsSection',
  { fallback: 'providers' },
);

// ─── Update notice (in-app "new version available" dialog) ───

/**
 * 控制「发现新版本」弹窗的提醒频率与版本跳过状态。
 * - `skippedVersion`：用户点「跳过此版本」后记录的版本号，等于最新版时不再弹窗。
 * - `lastPromptedAt`：上次弹窗的时间戳，用于 24h 节流（关闭/立即更新后写入）。
 */
export interface UpdateNoticeState {
  skippedVersion: string | null;
  lastPromptedAt: number;
}

export const updateNoticeState = storage.defineItem<UpdateNoticeState>(
  'local:updateNoticeState',
  { fallback: { skippedVersion: null, lastPromptedAt: 0 } },
);

/**
 * 扩展刚更新到的版本号，待侧边栏下次打开时消费：背景 SW 在
 * `chrome.runtime.onInstalled`（reason=update）时写入当前版本，侧边栏启动后读取
 * 并打开对应版本的更新日志页，随即清空。`null` 表示无待展示更新。
 * 之所以经持久标记而非更新时直接开标签，是为了保证只在用户主动打开侧边栏后才弹页。
 */
export const pendingChangelogVersion = storage.defineItem<string | null>(
  'local:pendingChangelogVersion',
  { fallback: null },
);

// ─── WebDAV 备份连接配置 ───

/**
 * WebDAV 远程备份的连接配置。归入备份的「密钥信息」分类（含明文密码），
 * 因此默认不备份、备份时单独警告并可加密。`null` 表示尚未配置。
 */
export interface WebDavConfig {
  /** WebDAV 服务端点 URL。 */
  url: string;
  username: string;
  password: string;
  /** 远程目录路径，如 '/cebian'。 */
  directory: string;
}

export const webdavConfig = storage.defineItem<WebDavConfig | null>(
  'local:webdavConfig',
  { fallback: null },
);

// ─── 跨对话记忆（cross-conversation memory） ───

/** 记忆整理（organize）的「用户配置」。运行结果（上次时间）分到 memoryOrganizeState，
 *  避免后台写结果时读改写覆盖用户在设置页改的配置。`auto/intervalDays/minNewMemories`
 *  驱动自动整理调度（旧装机缺这些字段时由 `resolveOrganizeSettings` 补默认）。 */
export interface MemoryOrganizeSettings {
  /** 整理用模型；缺省回退当前活跃模型。 */
  model?: ModelIdentity;
  /** 自动整理开关。默认 false。 */
  auto: boolean;
  /** 自动整理最小间隔天数。默认 14。 */
  intervalDays: number;
  /** 距上次成功整理、新增/改动记忆达到此数才自动跑。默认 30。 */
  minNewMemories: number;
}

/** 记忆整理的「运行结果态」（派生、非用户配置）。只有 organize manager 写它，故读改写无竞态；
 *  备份无意义（exclude）。设置页响应式读取以展示「上次整理时间」。 */
export interface MemoryOrganizeState {
  /** 上次「成功」整理的时间（冲突/失败跳过不更新）。 */
  lastRunAt?: number;
  /** 上次「尝试」整理的时间（含冲突/失败跳过；退避调度用，避免反复烧 token）。 */
  lastAttemptAt?: number;
}

/**
 * 跨对话记忆系统的持久设置。`enabled` 是主开关；`organize` 是整理子结构。
 *
 * `organize` 故意可选：早期装机只存了 `{ enabled }`，WXT 的 fallback 仅在 key
 * 整体缺失时生效、不会给「已存在但缺字段」的旧值补子结构（实测 version 迁移在旧值
 * 无 version meta 时也不触发）。故读取整理设置一律走 `resolveOrganizeSettings`，由它
 * 补默认值——这是唯一可靠且可测的回填点。
 */
export interface MemorySettings {
  /** Rotated when memory is disabled, including while the service worker is asleep. */
  followUpEpoch?: string;
  /** 记忆系统总开关。关闭时不注入记忆提示/索引、整理调度不运行；文件工具层不做硬拦截。默认 false（隐私优先）。 */
  enabled: boolean;
  /** 整理设置（旧装机可能缺；用 `resolveOrganizeSettings` 取规范值）。 */
  organize?: MemoryOrganizeSettings;
}

/** organize 子结构的默认值（新装机 fallback + 旧装机回填共用单一真理源）。默认偏保守：
 *  自动关、间隔 14 天、攒够 30 条新记忆才自动跑——基本不打扰、不意外烧 token。 */
const DEFAULT_ORGANIZE: MemoryOrganizeSettings = {
  auto: false,
  intervalDays: 14,
  minNewMemories: 30,
};

/** 取规范的整理设置：补齐旧装机缺失的 organize 子结构。所有整理逻辑读设置的唯一入口。 */
export function resolveOrganizeSettings(s: MemorySettings): MemoryOrganizeSettings {
  return { ...DEFAULT_ORGANIZE, ...s.organize };
}

export const memorySettings = storage.defineItem<MemorySettings>(
  'local:memorySettings',
  { fallback: { enabled: false, organize: { ...DEFAULT_ORGANIZE } } },
);

/** 整理运行结果态（派生）。只有 organize manager 写；fallback 空对象。 */
export const memoryOrganizeState = storage.defineItem<MemoryOrganizeState>(
  'local:memoryOrganizeState',
  { fallback: {} },
);

// ─── 页面交互（悬浮球 + 划词工具条） ───

/** 划词工具条相对选区的首选位置；该侧放不下时自动翻到另一侧。 */
export type ToolbarPlacement = 'above' | 'below';

/**
 * 注入页面的交互功能设置：贴边悬浮球（单击拉起侧边栏）与划词工具条（复制 / 解释 /
 * 翻译）。两块 UI 各有显示开关；工具条的 AI 单独配置，缺省回退对话主模型。
 *
 * `toolbarModel` 缺省（undefined）= 跟随主模型，语义同压缩模型的「跟随对话模型」。
 */
export interface PageInteractionSettings {
  ball: BallOptions;
  /** 悬浮球显示开关。默认 true */
  showFloatingBall: boolean;
  ballSize: 32 | 40 | 48;
  /** 空闲时的不透明度百分比 */
  ballOpacity: number;
  /** 划词工具条显示开关。默认 true */
  showSelectionToolbar: boolean;
  /** 划词工具条放在选区上方还是下方。默认 'above' */
  toolbarPlacement: ToolbarPlacement;
  searchMode: 'ai' | 'engine';
  /** 工具条专用模型；缺省回退主模型 */
  toolbarModel?: ModelIdentity;
  /** 悬浮球的页面生效范围（include 空 = 所有页面，exclude 优先扣除） */
  ballPages: PageScope;
  /** 划词工具条的页面生效范围。与悬浮球各存一份——两块 UI 的干扰场景不同 */
  toolbarPages: PageScope;
}

/** 页面交互设置默认值（新装机 fallback + 旧装机字段回填共用单一真理源）。 */
const DEFAULT_PAGE_INTERACTION: PageInteractionSettings = {
  showFloatingBall: true,
  ball: resolveBall(),
  ballSize: 40,
  ballOpacity: 60,
  showSelectionToolbar: true,
  toolbarPlacement: 'above',
  searchMode: 'ai',
  ballPages: { include: [], exclude: [] },
  toolbarPages: { include: [], exclude: [] },
};

/**
 * 未发布的开发版本里，两块 UI 的范围各是一份「隐藏页面」列表。读取时按 exclude 映射
 * 过来，免得开发期配过的规则静默失效（发布用户没有这份数据）。
 *
 * 这层兼容只在**读**路径上：备份采集 / 恢复原样读写值，未编辑过的数据会一直是旧形状，
 * 故它得留着，除非哪天真写一次持久化迁移。
 */
interface LegacyHiddenPages {
  ballHiddenPages?: string[];
  toolbarHiddenPages?: string[];
}

/**
 * 取规范的页面交互设置：补齐旧装机 / 部分写入缺失的字段。读设置的唯一入口。
 *
 * 两点要紧：
 * 1. 版本判据是「存的值里**有没有**新字段」，而不是「新字段是否为空」。用户把范围清空
 *    也是一种明确选择，若按「空就回读旧列表」处理，旧规则会被一次次复活、永远删不掉。
 * 2. 返回值显式只含规范字段，把旧字段丢掉——主面板是整个对象写回 storage 的，带着旧
 *    字段就会把它一直存下去。
 */
export function resolvePageInteractionSettings(
  s: Partial<PageInteractionSettings> | undefined,
): PageInteractionSettings {
  const merged = { ...DEFAULT_PAGE_INTERACTION, ...s };
  const legacy = s as LegacyHiddenPages | undefined;
  const scopeOf = (
    key: 'ballPages' | 'toolbarPages',
    legacyHidden: string[] | undefined,
  ): PageScope =>
    s && Object.hasOwn(s, key)
      ? resolvePageScope(merged[key])
      : { include: [], exclude: [...(legacyHidden ?? [])] };

  return {
    showFloatingBall: merged.showFloatingBall,
    ball: resolveBall(s?.ball),
    ballSize: merged.ballSize === 32 || merged.ballSize === 48 ? merged.ballSize : DEFAULT_PAGE_INTERACTION.ballSize,
    ballOpacity: Number.isFinite(merged.ballOpacity)
      ? Math.min(100, Math.max(20, Math.round(merged.ballOpacity)))
      : DEFAULT_PAGE_INTERACTION.ballOpacity,
    showSelectionToolbar: merged.showSelectionToolbar,
    // 备份恢复原样写回存储值，可能带进非法值；不认识的一律回退默认。
    toolbarPlacement: merged.toolbarPlacement === 'below' ? 'below' : 'above',
    searchMode: merged.searchMode === 'engine' ? 'engine' : 'ai',
    ...(merged.toolbarModel ? { toolbarModel: merged.toolbarModel } : {}),
    ballPages: scopeOf('ballPages', legacy?.ballHiddenPages),
    toolbarPages: scopeOf('toolbarPages', legacy?.toolbarHiddenPages),
  };
}

export const pageInteractionSettings = storage.defineItem<PageInteractionSettings>(
  'local:pageInteractionSettings',
  { fallback: { ...DEFAULT_PAGE_INTERACTION } },
);

/**
 * 划词工具条上的动作配置：内置动作的覆盖层（启停 / 改名 / 限定页面 / 后处理脚本）
 * 与用户自定义动作。与 `pageInteractionSettings` 分开存——前者是「功能开关」，
 * 这里是随用户编辑频繁增删的内容集合，混在一起会让每次改动都重写整份开关。
 */
export const DEFAULT_PAGE_ACTIONS_CONFIG: PageActionsConfig = {
  builtin: {},
  custom: [],
};

/** 取规范的划词动作配置：补齐缺失字段并复制集合，读配置的唯一入口。 */
export function resolvePageActionsConfig(
  c: Partial<PageActionsConfig> | undefined,
): PageActionsConfig {
  return {
    builtin: { ...(c?.builtin ?? {}) },
    custom: [...(c?.custom ?? [])],
    ...(c?.order ? { order: [...c.order] } : {}),
  };
}

export const pageActionsConfig = storage.defineItem<PageActionsConfig>(
  'local:pageActionsConfig',
  { fallback: { ...DEFAULT_PAGE_ACTIONS_CONFIG } },
);

/**
 * 联网搜索引擎配置：内置引擎的覆盖层（启停 / 改地址 / 改抽取脚本 / 改适用场景）、
 * 用户自定义引擎与回退顺序。形状归属其概念（lib/search），这里只声明持久化位置。
 */
export const DEFAULT_SEARCH_ENGINES_CONFIG: SearchEnginesConfig = {
  builtin: {},
  custom: [],
};

/** 取规范的搜索引擎配置：补齐缺失字段并复制集合，读配置的唯一入口。 */
export function resolveSearchEnginesConfig(
  c: Partial<SearchEnginesConfig> | undefined,
): SearchEnginesConfig {
  return {
    builtin: { ...(c?.builtin ?? {}) },
    custom: [...(c?.custom ?? [])],
    ...(c?.order ? { order: [...c.order] } : {}),
  };
}

export const searchEnginesConfig = storage.defineItem<SearchEnginesConfig>(
  'local:searchEnginesConfig',
  { fallback: { ...DEFAULT_SEARCH_ENGINES_CONFIG } },
);

/**
 * 悬浮球的位置（拖拽后记住）：贴哪侧边 + 垂直位置比例（0-1，相对视口高，跨
 * 分辨率 / 缩放稳定）。随普通设置参与备份恢复，读取 / 恢复走 {@link resolveFloatingBallPosition}。
 */
export interface FloatingBallPosition {
  side: 'left' | 'right';
  topRatio: number;
}

/** 悬浮球默认位置（存储 fallback 与组件初值共用单一真理源）。 */
export const DEFAULT_FLOATING_BALL_POSITION: FloatingBallPosition = {
  side: 'right',
  topRatio: 0.62,
};

/** 归一化悬浮球停靠侧边与高度比例：防损坏 / 手改备份把悬浮球放到视口之外。 */
export function resolveFloatingBallPosition(
  pos: Partial<FloatingBallPosition> | null | undefined,
): FloatingBallPosition {
  const side: FloatingBallPosition['side'] = pos?.side === 'left' ? 'left' : 'right';
  const rawRatio = pos?.topRatio;
  const topRatio =
    typeof rawRatio === 'number' && Number.isFinite(rawRatio)
      ? Math.min(1, Math.max(0, rawRatio))
      : DEFAULT_FLOATING_BALL_POSITION.topRatio;
  return { side, topRatio };
}

export const floatingBallPosition = storage.defineItem<FloatingBallPosition>(
  'local:floatingBallPosition',
  { fallback: { ...DEFAULT_FLOATING_BALL_POSITION } },
);

/**
 * 「在侧边栏继续」的交接标记：内容脚本点「继续」后，background 固化一条会话并把
 * sessionId + 目标 windowId 写在此处；对应窗口的侧边栏（可能刚被打开）监听到且
 * windowId 匹配时才跳转并清空——避免多窗口时其它面板误跳。派生一次性信号，
 * 备份无意义（exclude）。`null` 表示无待跳转。
 */
export type HistoryTab = 'regular' | 'automatic' | 'archived';

export interface SidePanelHandoff {
  taskPage?: TaskPage;
  historyTab?: HistoryTab | null;
  /** Compatibility with handoffs written by an older extension page. */
  historyAutomatic?: boolean | null;
  libraryView?: string | null;
  /** 展开/返回多栏工作区时携带的完整 1–3 栏布局快照；普通单会话交接省略此字段。 */
  layout?: WorkspaceLayoutState;
  sessionId: string;
  windowId: number;
}

export const pendingSidePanelHandoff = storage.defineItem<SidePanelHandoff | null>(
  'local:pendingSidePanelHandoff',
  { fallback: null },
);

/**
 * 侧边栏 1–3 栏工作区的本机布局持久化（栏数、顺序、宽度比例、绑定的 sessionId 与激活栏）。
 * 纯设备本地 UI 状态，不含密钥，备份归类为 exclude；`null` 表示尚未保存过布局。
 */
export const workspaceLayout = storage.defineItem<WorkspaceLayoutState | null>(
  'local:workspaceLayout',
  { fallback: null },
);

/** One-time schedules and their local execution summaries belong to this device. */
export const onceTasks = storage.defineItem<OnceTask[]>('local:onceTasks', { fallback: [] });

// ─── 虚拟 Shell 沙箱（virtual shell） ───

/**
 * 浏览器内虚拟 Shell 沙箱（`run_shell`）的持久设置：
 * - `enabled`：总开关。关闭后会话不再向模型声明 `run_shell`，也不注入 `<shell-execution>` 提示词。默认 `true`。
 * - `strictReadOnly`：严格只读模式。开启后永久禁止写/删/动态命令，且运行期适配器强制锁定 `readonly`。默认 `false`。
 */
export interface VirtualShellSettings {
  enabled: boolean;
  strictReadOnly: boolean;
}

const DEFAULT_VIRTUAL_SHELL: VirtualShellSettings = {
  enabled: true,
  strictReadOnly: false,
};

/**
 * 取规范的虚拟 Shell 设置：缺字段或非布尔脏值（如备份导入/手改 JSON）一律回落默认。
 * 所有读取虚拟 Shell 设置的地方都走这里。
 */
export function resolveVirtualShellSettings(
  s: Partial<VirtualShellSettings> | null | undefined,
): VirtualShellSettings {
  return {
    enabled: typeof s?.enabled === 'boolean' ? s.enabled : DEFAULT_VIRTUAL_SHELL.enabled,
    strictReadOnly:
      typeof s?.strictReadOnly === 'boolean' ? s.strictReadOnly : DEFAULT_VIRTUAL_SHELL.strictReadOnly,
  };
}

export const virtualShellSettings = storage.defineItem<VirtualShellSettings>(
  'local:virtualShellSettings',
  { fallback: { ...DEFAULT_VIRTUAL_SHELL } },
);
