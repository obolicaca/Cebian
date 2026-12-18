// 浏览器内虚拟 Shell 沙箱共享类型契约。
//
// 职责：收口静态分类级别、运行期安全违例、工具侧通道结构（RunShellDetails）以及
// 写时复制（CoW）撤销检查点使用的写前钩子接口，不包含任何运行时逻辑。

/** 虚拟 Shell 文件系统适配器的运行期访问模式。 */
type ShellAccessMode = 'readonly' | 'readwrite';

/**
 * 虚拟 Shell 文件系统作用域：
 * - `workspace`：仅当前会话工作区 + 内存 `/tmp`（默认）；
 * - `global`：整个 VFS + 内存 `/tmp`，系统初始目录与会话工作区根目录本身禁止删除 / 改名 / 改权限。
 */
type ShellFsScope = 'workspace' | 'global';

/** 命令静态风险分类结果，映射至三档审批策略（ask / assist / full）。 */
type ShellRiskLevel =
  | 'readonly'
  | 'workspaceWrite'
  | 'destructiveOrDynamic'
  | 'blocked';

/** 文件系统适配器拦截的安全违例类型。 */
type ShellSecurityViolationCode =
  | 'readonly-write'
  | 'protected-path'
  | 'cross-session'
  | 'path-escape'
  | 'symlink-escape'
  | 'invalid-path'
  | 'system-path';

/** 文件系统适配器记录的结构化安全违例详情。 */
interface ShellSecurityViolation {
  code: ShellSecurityViolationCode;
  operation: string;
  path: string;
  message: string;
}

/** 工作区文件变更类别（供变更徽章与写时复制撤销使用）。 */
type ShellFileChangeKind = 'created' | 'modified' | 'deleted';

/** 单条工作区文件变更记录。 */
interface ShellFileChange {
  path: string;
  kind: ShellFileChangeKind;
}

/** 单次撤销检查点的选项。 */
interface ShellUndoOptions {
  /** 存在后续修改冲突时是否强制覆盖还原（需用户二次确认后传 `true`）。 */
  force?: boolean;
}

/** 单次撤销检查点的结构化结果（供撤销存储、执行器、后台 IPC 与终端卡片共用）。 */
type ShellUndoResult =
  | { ok: true; restored: ShellFileChange[] }
  | { ok: false; reason: 'not_found' | 'already_undone' | 'busy' | 'cancelled' }
  | { ok: false; reason: 'conflict'; conflicts: string[] }
  | { ok: false; reason: 'error'; error: string };

/**
 * `run_shell` 工具的结构化侧通道（`details`），仅供前端终端卡片、产物预览与持久化消费，
 * 不暴露给 LLM；遵循 Cebian 工具契约，不携带冗余 `status` 字段（由 `message.isError` 表达）。
 */
interface RunShellDetails {
  command: string;
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
  spillPath?: string;
  outputFilePath?: string;
  changedFiles?: ShellFileChange[];
  undoCheckpointId?: string;
}

/** 持久化工作区写前钩子的变更操作类型。 */
type ShellWorkspaceWriteKind =
  | 'write'
  | 'append'
  | 'mkdir'
  | 'delete'
  | 'move'
  | 'metadata'
  | 'symlink'
  | 'link';

/** 持久化工作区写前钩子事件（在真正改写 IndexedDB VFS 前触发）。 */
interface ShellWorkspaceMutationEvent {
  kind: ShellWorkspaceWriteKind;
  /** 规范化后的目标工作区绝对路径。 */
  path: string;
  /** 仅在 `move` / `link` 等双路径操作时提供来源工作区绝对路径。 */
  sourcePath?: string;
}

/**
 * 写前回调接口：供写时复制（CoW）撤销检查点使用，
 * 以便在覆写、追加、重命名、删除或修改元数据之前对原文件拍下快照。
 */
type ShellBeforeWorkspaceWriteHook = (
  event: ShellWorkspaceMutationEvent,
) => void | Promise<void>;

/** 虚拟 Shell 内置文档提取支持的文档类型（供 `extractors.ts` 与 `extractors-direct.ts` 共用）。 */
type ShellExtractKind = 'office' | 'pdf';

/** `pdf2txt` 内置管道命令的提取参数。 */
interface ShellPdfExtractOptions {
  /** 可选 1-based 页码范围（如 `"1-3,5"`）。 */
  pageRange?: string;
  /** 可选外部取消信号（响应超时或用户停止生成）。 */
  signal?: AbortSignal;
}

/**
 * 虚拟 Shell 只读文档文本提取边界（供 `office2txt` / `pdf2txt` 注入）。
 *
 * 生产环境由 `lib/shell/extractors.ts` 实现（Chrome MV3 走 Offscreen，Firefox MV2 经隐藏同源
 * `offscreen.html` iframe + `MessageChannel` 委托解析），
 * 单元测试可注入轻量只读替身以实现零 Worker 确定性管道测试。
 */
interface ShellDocumentExtractor {
  extractOfficeText(absPath: string, signal?: AbortSignal): Promise<string>;
  extractPdfText(absPath: string, options?: ShellPdfExtractOptions): Promise<string>;
}

/** 会话级虚拟 Shell 持久化上下文快照（仅暴露工作目录与变量名清单，不泄露变量值）。 */
interface ShellSessionState {
  workspaceRoot: string;
  cwd: string;
  /** 相对于 `workspaceRoot` 的子目录路径；位于工作区根目录时为空串 `''`。 */
  relativeCwd: string;
  /** 当前持久化保留的用户导出环境变量名列表（按字典序升序排列）。 */
  envKeys: string[];
}

export type {
  RunShellDetails,
  ShellAccessMode,
  ShellBeforeWorkspaceWriteHook,
  ShellDocumentExtractor,
  ShellExtractKind,
  ShellFileChange,
  ShellFileChangeKind,
  ShellFsScope,
  ShellPdfExtractOptions,
  ShellRiskLevel,
  ShellSecurityViolation,
  ShellSecurityViolationCode,
  ShellSessionState,
  ShellUndoOptions,
  ShellUndoResult,
  ShellWorkspaceMutationEvent,
  ShellWorkspaceWriteKind,
};
