// 备份与恢复的共享类型词汇。
//
// 这里只放跨任务复用的契约：manifest 结构、备份分类、恢复策略 / 计划。
// 具体的 config.json / credentials.json / sessions/{uuid}.json 负载形状由 collect /
// restore 阶段定义，不在此处提前固化。

/** Version 2 adds task runs and the complete Library workspace tree.
 * Version 1 remains readable. Its omitted categories leave local data intact. */
export const BACKUP_FORMAT_VERSION = 2;

/** 用户可见的备份分类。 */
export type BackupCategory = 'sessions' | 'settings' | 'skillsPrompts' | 'credentials' | 'memories' | 'library' | 'tasks';

/** 恢复语义：merge = 只增不减；replace = 清空后照搬。 */
export type RestoreStrategy = 'merge' | 'replace';

// ─── manifest（始终明文，恢复前可读） ───

/** 加密元信息。salt / iv 随机且非敏感，放明文是密码学标准做法。 */
export interface BackupEncryptionMeta {
  algo: 'AES-GCM';
  kdf: 'PBKDF2';
  hash: 'SHA-256';
  iterations: number;
  /** base64 编码的随机 salt。 */
  salt: string;
  /** base64 编码的随机 IV。 */
  iv: string;
}

/** 「会话记录」分类在 manifest 中的摘要。 */
export interface SessionsCategorySummary {
  included: boolean;
  /** 会话条目数。 */
  count?: number;
  /** 是否一并备份了工作区文件。 */
  workspaces?: boolean;
}

/** 「普通设置」分类摘要。 */
export interface SettingsCategorySummary {
  included: boolean;
  /** 是否包含浏览器 MCP（WebMCP 白名单与扩展 MCP 源）配置。 */
  hasBrowserMcp?: boolean;
}

/** 「密钥信息」分类摘要（仅非敏感计数，绝不暴露密钥或厂商名）。 */
export interface CredentialsCategorySummary {
  included: boolean;
  /** API Key 凭据数量（含自定义提供商 API Key）。 */
  apiKeyCount?: number;
  /** OAuth 令牌数量（跨浏览器可能过期或需要重新登录）。 */
  oauthCount?: number;
  /** 含自定义请求头的自定义提供商数量。 */
  customHeaderCount?: number;
  /** 含 Bearer Token 或自定义请求头的 MCP 服务器数量。 */
  mcpSecretCount?: number;
  /** 是否包含 WebDAV 连接配置。 */
  hasWebdav?: boolean;
  /** 导出时是否包含 OAuth 令牌（旧备份缺省视为 true）。 */
  includesOAuth?: boolean;
}

/** 「技能与提示词」分类摘要。 */
export interface SkillsPromptsCategorySummary {
  included: boolean;
  fileCount?: number;
  /** 导出时自动省略的未改动内置默认技能名称（恢复时保留目标版本默认技能）。 */
  omittedDefaultSkills?: string[];
}

/** 「跨对话记忆」分类摘要。 */
export interface MemoriesCategorySummary {
  included: boolean;
  fileCount?: number;
}

/** 「资料库」分类摘要。 */
export interface LibraryCategorySummary {
  included: boolean;
  count?: number;
  fileCount?: number;
  workspaceFileCount?: number;
}

/** 「自动任务」分类摘要。 */
export interface TasksCategorySummary {
  included: boolean;
  taskCount?: number;
  runCount?: number;
  /** 是否附带历史执行记录（false 表示仅含任务规则定义；旧备份缺省视为 true）。 */
  includesRuns?: boolean;
}

/** manifest 的 categories 块：各分类是否包含 + 条目数（无敏感值）。 */
export interface BackupCategorySummaries {
  sessions: SessionsCategorySummary;
  settings: SettingsCategorySummary;
  credentials: CredentialsCategorySummary;
  skillsPrompts: SkillsPromptsCategorySummary;
  memories: MemoriesCategorySummary;
  library?: LibraryCategorySummary;
  tasks?: TasksCategorySummary;
}

/** 一个 VFS 分类的归属：一组根目录前缀 + 该分类下的文件数。单根分类（如
 *  工作区）写成只含一个根的 `roots`。 */
export interface VfsRootGroup {
  roots: string[];
  fileCount: number;
}

/**
 * VFS 分类归属：不靠目录划分类，而是声明每类对应的「路径前缀」，恢复时按前缀
 * 过滤 vfs/ 内容决定哪些写回。分类与目录解耦。
 */
export interface BackupVfsManifest {
  skillsPrompts?: VfsRootGroup;
  workspaces?: VfsRootGroup;
  memories?: VfsRootGroup;
  library?: VfsRootGroup;
}

/** 备份包的明文 manifest。 */
export interface BackupManifest {
  formatVersion: number;
  app: 'cebian';
  /** 来源扩展版本。 */
  appVersion: string;
  createdAt: number;
  name: string;
  description: string;
  encrypted: boolean;
  /** 仅当 encrypted=true 时存在；不含口令、不含明文数据。 */
  encryption?: BackupEncryptionMeta;
  categories: BackupCategorySummaries;
  vfs?: BackupVfsManifest;
}

// ─── 创建 / 恢复时的用户选择 ───

/** 创建备份时的用户选择。 */
export interface BackupOptions {
  name: string;
  description: string;
  /** 勾选的分类。 */
  categories: BackupCategory[];
  /** 是否一并备份工作区文件。 */
  includeWorkspaces: boolean;
  /** 勾选 tasks 时是否附带历史执行记录（runs / runInputs）。缺省 true。 */
  includeTaskRuns?: boolean;
  /** 勾选 credentials 时是否包含易过期的 OAuth 登录令牌。缺省 true。 */
  includeOAuthTokens?: boolean;
  /** 设置则启用口令加密；不设则明文。 */
  password?: string;
}

/** 恢复时的用户选择。 */
export interface RestorePlan {
  strategy: RestoreStrategy;
  /** 要恢复的分类（取备份含有的与用户勾选的交集）。 */
  categories: BackupCategory[];
}
