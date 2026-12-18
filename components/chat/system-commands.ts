import type { SlashToken } from '@/lib/ai-config/skill-tokens';
import type { ContextUsage } from '@/lib/ipc/protocol';
import { formatCompactCount } from '@/lib/utils';

export type SystemCommandName = 'new' | 'clear' | 'compact' | 'prune' | 'exit';

export interface SystemCommand {
  readonly name: SystemCommandName;
  /** 是否允许命令后附带参数文本（目前仅 `/compact <保留重点>` 支持）。 */
  readonly acceptsArgs: boolean;
  /** 英文检索别名（配合本地化描述一起参与 `/` 菜单搜索过滤）。 */
  readonly keywords: readonly string[];
}

export interface ParsedSystemCommand {
  name: SystemCommandName;
  args: string;
}

interface SystemCommandToken {
  name: SystemCommandName;
  from: 0;
  to: number;
}

const SYSTEM_COMMANDS: readonly SystemCommand[] = [
  { name: 'new', acceptsArgs: false, keywords: ['new', 'chat', 'session', 'start'] },
  { name: 'clear', acceptsArgs: false, keywords: ['clear', 'reset', 'clean', 'empty'] },
  { name: 'compact', acceptsArgs: true, keywords: ['compact', 'compress', 'summarize', 'summary'] },
  { name: 'prune', acceptsArgs: false, keywords: ['prune', 'trim', 'light', 'tool', 'clean'] },
  { name: 'exit', acceptsArgs: false, keywords: ['exit', 'close', 'quit', 'hide'] },
];

const COMMAND_BY_NAME = new Map<string, SystemCommand>(
  SYSTEM_COMMANDS.map((cmd) => [cmd.name, cmd]),
);

const COMMAND_LINE_RE = /^\/([a-zA-Z]+)(?:\s+([\s\S]*))?$/;

/**
 * 解析句首内置系统命令。
 *
 * 仅在聊天模式（非 `initialDraft`）、无附件/内联引用、且文本以位置 0 的 `/` 开头时生效：
 * - 不接受参数的命令若后面跟了非空正文，一律按普通文本放行，避免误拦截类似 `/new feature...`；
 * - `/compact` 允许后接任意单行/多行保留重点文本；
 * - 未注册的 `/xxx` 返回 `null`，维持原有普通消息语义。
 */
function parseSystemCommand(
  text: string,
  options: { initialDraft?: boolean; hasExtraContent?: boolean } = {},
): ParsedSystemCommand | null {
  if (options.initialDraft || options.hasExtraContent) return null;
  if (!text.startsWith('/')) return null;
  const match = COMMAND_LINE_RE.exec(text);
  if (!match) return null;
  const command = COMMAND_BY_NAME.get(match[1].toLowerCase());
  if (!command) return null;
  const args = (match[2] ?? '').trim();
  if (!command.acceptsArgs && args.length > 0) return null;
  return { name: command.name, args };
}

/**
 * 判断当前 `/` 菜单上下文是否应该展示内置系统命令分区。
 *
 * - 非聊天草稿（如定时任务素材编辑）或已附带附件/Prompt/Skill 时不展示；
 * - 通过输入 `/` 触发时，仅当 `/` 位于位置 0 时展示（句中 `/` 如 URL 路径绝不出现系统命令）；
 * - 通过工具栏 `/` 按钮打开时，仅当当前输入正文为空白时展示。
 */
function canShowSystemCommands(options: {
  initialDraft?: boolean;
  slashToken: SlashToken | null;
  slashSearch: string | null;
  value: string;
  hasExtraContent?: boolean;
}): boolean {
  if (options.initialDraft || options.hasExtraContent) return false;
  if (options.slashToken) {
    // 工具栏 `/` 按钮产生零宽 token（from === to）：仅当输入框整体为空白时展示，避免在已有草稿前误清空。
    if (options.slashToken.from === options.slashToken.to) {
      return options.value.trim() === '';
    }
    // 键入 `/` 产生的非零宽 token：必须在句首位置 0 且其后无其他未清空的正文。
    return options.slashToken.from === 0 && options.value.slice(options.slashToken.to).trim() === '';
  }
  if (options.slashSearch !== null) return options.value.trim() === '';
  return false;
}

/** 按命令名、英文关键字与本地化描述过滤系统命令列表。 */
function filterSystemCommands(
  rawQuery: string,
  getDescription: (name: SystemCommandName) => string,
): readonly SystemCommand[] {
  const normalized = rawQuery.trim().replace(/^\/+/, '').toLowerCase();
  if (!normalized) return SYSTEM_COMMANDS;
  return SYSTEM_COMMANDS.filter((cmd) =>
    cmd.name.includes(normalized)
    || cmd.keywords.some((kw) => kw.includes(normalized))
    || getDescription(cmd.name).toLowerCase().includes(normalized),
  );
}

/** 为 `/compact` 与 `/prune` 计算右侧轻量状态提示（例如 `82%`、`~12K`）。 */
function getSystemCommandHint(
  name: SystemCommandName,
  usage: ContextUsage | null,
): string | null {
  if (!usage || !Number.isFinite(usage.contextWindow) || usage.contextWindow <= 0) return null;
  if (name === 'compact') {
    return `${Math.round((usage.tokens / usage.contextWindow) * 100)}%`;
  }
  if (name === 'prune' && usage.reclaimableToolTokens > 0) {
    return `~${formatCompactCount(usage.reclaimableToolTokens)}`;
  }
  return null;
}

const PILL_ICON_PREFIX =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="size-3.5 shrink-0" aria-hidden="true">';

/** CodeMirror 内联指令 pill 使用的 Lucide 图标 SVG（与 `/` 菜单图标一一对应）。 */
const SYSTEM_COMMAND_PILL_ICON_SVG: Readonly<Record<SystemCommandName, string>> = {
  new: `${PILL_ICON_PREFIX}<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/></svg>`,
  clear: `${PILL_ICON_PREFIX}<path d="M21 21H8a2 2 0 0 1-1.42-.587l-3.994-3.999a2 2 0 0 1 0-2.828l10-10a2 2 0 0 1 2.829 0l5.999 6a2 2 0 0 1 0 2.828L12.834 21"/><path d="m5.082 11.09 8.828 8.828"/></svg>`,
  compact: `${PILL_ICON_PREFIX}<path d="M10 12H8"/><path d="M12 22v-6"/><path d="M12 8V2"/><path d="m15 19-3-3-3 3"/><path d="m15 5-3 3-3-3"/><path d="M16 12h-2"/><path d="M22 12h-2"/><path d="M4 12H2"/></svg>`,
  prune: `${PILL_ICON_PREFIX}<circle cx="6" cy="6" r="3"/><path d="M8.12 8.12 12 12"/><path d="M20 4 8.12 15.88"/><circle cx="6" cy="18" r="3"/><path d="M14.8 14.8 20 20"/></svg>`,
  exit: `${PILL_ICON_PREFIX}<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/><path d="m8 9 3 3-3 3"/></svg>`,
};

/**
 * 返回句首可自动绑定为内联指令胶囊的文本区间 `[0, to)`。
 * `requireDelimiter` 为 true 时要求指令后已键入空白分隔符（如 `/clear `），避免输入 `/new-post` 或同名提示词时过早截断 `/` 菜单。
 */
function findSystemCommandToken(
  text: string,
  options: { initialDraft?: boolean; hasExtraContent?: boolean; requireDelimiter?: boolean } = {},
): SystemCommandToken | null {
  const parsed = parseSystemCommand(text, options);
  if (!parsed) return null;
  const to = 1 + parsed.name.length;
  if (options.requireDelimiter && !/\s/.test(text[to] ?? '')) return null;
  return { name: parsed.name, from: 0, to };
}

export {
  SYSTEM_COMMANDS,
  SYSTEM_COMMAND_PILL_ICON_SVG,
  canShowSystemCommands,
  filterSystemCommands,
  findSystemCommandToken,
  getSystemCommandHint,
  parseSystemCommand,
};
