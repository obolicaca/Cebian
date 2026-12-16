// ─── VFS paths ───

/** Absolute VFS base path for Cebian user config. */
export const CEBIAN_HOME = '/home/user/.cebian';

/** 各会话工作区目录的公共父目录（`/workspaces/{sessionId}/`）。是 VFS 的结构性
 *  根之一——作单一事实源，供 vfs 的受保护根清单与备份布局共用。 */
export const WORKSPACES_ROOT = '/workspaces';

/** 本地上传文件的结构性根目录。 */
export const UPLOADS_ROOT = '/uploads';

/** Tilde-prefixed path to prompts directory (used by scanner / agent). */
export const CEBIAN_PROMPTS_DIR = '~/.cebian/prompts';

/** Tilde-prefixed path to skills directory (used by scanner / agent). */
export const CEBIAN_SKILLS_DIR = '~/.cebian/skills';

/** 记忆系统根目录的 tilde 路径（scanner / agent / 设置页共用）。 */
export const CEBIAN_MEMORIES_DIR = '~/.cebian/memories';

/** 记忆整理的 staging 副本目录：整理 agent 只在此操作，live 不受影响（见整理事务设计）。 */
export const CEBIAN_MEMORIES_STAGING_DIR = '~/.cebian/.memories-organizing';

/** 整理提交的「committing」标记文件：存在 = 上次崩在「staging→live 替换」中途，启动时幂等重做。 */
export const CEBIAN_MEMORIES_COMMIT_MARKER = '~/.cebian/.memories-committing';

/** Standard entry file for a skill package. */
export const SKILL_ENTRY_FILE = 'SKILL.md';

/** 某个会话的工作区目录（`/workspaces/{sessionId}`）。会话删除 / 分叉 / 备份采集
 *  共用，避免各处手拼路径漂移。 */
export function workspaceRootForSession(sessionId: string): string {
  return `${WORKSPACES_ROOT}/${sessionId}`;
}

/** 会话上下文归档子目录名（点号开头，与普通产出物隔离，随会话删除/分叉自动清理或继承）。 */
export const CONTEXT_ARCHIVE_DIR = '.context-archive';

/** 某个会话的上下文无损归档目录（`/workspaces/{sessionId}/.context-archive`）。 */
export function contextArchiveDirForSession(sessionId: string): string {
  return `${workspaceRootForSession(sessionId)}/${CONTEXT_ARCHIVE_DIR}`;
}

/** 判断规范化后的 VFS 路径是否落在任意会话的上下文归档目录内（资料库据此过滤内部归档）。 */
export function isContextArchivePath(path: string): boolean {
  if (!path.startsWith(`${WORKSPACES_ROOT}/`)) return false;
  const parts = path.split('/');
  return parts[3] === CONTEXT_ARCHIVE_DIR;
}
