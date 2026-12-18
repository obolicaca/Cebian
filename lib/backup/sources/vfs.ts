// VFS（lightning-fs 虚拟文件系统）这个备份「源」的采集 / 恢复编排。
//
// VFS 装技能、提示词、工作区文件。它在扩展页面同源可直接读写，不经 background。
// 本源不认识「技能 / 工作区」这些分类概念，只认识路径前缀（roots）——分类到 roots
// 的映射由顶层 collect / restore 编排持有，和 storage registry 解耦同理。
//
// 文件在 bundle 里的 key 形如 `vfs/<去前导斜杠的绝对路径>`，例如 VFS 里的
// `/home/user/.cebian/skills/foo/SKILL.md` → `vfs/home/user/.cebian/skills/foo/SKILL.md`。
// 这层 `vfs/` 前缀是 VFS 在 payload 内的命名空间；archive 打包时还会再套一层
// `payload/`。

import { vfs, normalizePath, isProtectedVfsRoot } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DIR } from '@/lib/persistence/vfs-paths';
import { isUnmodifiedDefaultSkill, type DefaultSkillPackage } from '@/lib/ai-config/default-skills';
import { clearSkillGrant } from '@/lib/ai-config/skill-grants';
import {
  vfsPathToKey,
  vfsKeyToPath,
  isVfsKey,
  isUnderAnyRoot,
} from '../payload-format';
import type { RestoreStrategy } from '../types';

const SKILLS_ROOT = normalizePath(CEBIAN_SKILLS_DIR);

/** 从 VFS 绝对路径提取顶层技能目录名（`/home/user/.cebian/skills/<name>/...` → `<name>`）。 */
function skillNameFromPath(absPath: string): string | null {
  const prefix = `${SKILLS_ROOT}/`;
  if (!absPath.startsWith(prefix)) return null;
  const rest = absPath.slice(prefix.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  return rest.slice(0, slash);
}

/** 按顶层技能名把 bundle 内落在技能目录下的文件分组（保留相对技能目录的路径）。 */
function groupSkillBundleFiles(
  files: Record<string, Uint8Array>,
): Map<string, { keys: string[]; relFiles: Record<string, Uint8Array> }> {
  const grouped = new Map<string, { keys: string[]; relFiles: Record<string, Uint8Array> }>();
  const prefix = `${SKILLS_ROOT}/`;
  for (const [key, bytes] of Object.entries(files)) {
    if (!isVfsKey(key)) continue;
    const absPath = vfsKeyToPath(key);
    if (!absPath.startsWith(prefix)) continue;
    const rest = absPath.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) continue;
    const name = rest.slice(0, slash);
    const relPath = rest.slice(slash + 1);
    if (!relPath) continue;
    let bucket = grouped.get(name);
    if (!bucket) {
      // 使用 null 原型对象，防止恶意相对路径 `__proto__` 污染原型链或逃避 Object.entries。
      bucket = { keys: [], relFiles: Object.create(null) as Record<string, Uint8Array> };
      grouped.set(name, bucket);
    }
    bucket.keys.push(key);
    bucket.relFiles[relPath] = bytes;
  }
  return grouped;
}

/**
 * 找出 bundle 中与当前或历史官方内置默认技能完全一致（未改动）的文件 key 集合与技能名清单。
 * 供导出端精简（不把未改动内置技能打进包）与恢复端防降级（忽略旧备份中的未改动内置技能）共用。
 */
export async function findUnmodifiedDefaultSkills(
  files: Record<string, Uint8Array>,
  packages: readonly DefaultSkillPackage[],
): Promise<{ skillNames: string[]; keys: Set<string> }> {
  const grouped = groupSkillBundleFiles(files);
  const skillNames: string[] = [];
  const keys = new Set<string>();
  for (const [name, bucket] of grouped) {
    if (await isUnmodifiedDefaultSkill(name, bucket.relFiles, packages)) {
      skillNames.push(name);
      for (const key of bucket.keys) keys.add(key);
    }
  }
  skillNames.sort();
  return { skillNames, keys };
}

/** 导出端精简：从采集结果中剔除未改动的内置默认技能，不修改入参。 */
export async function omitUnmodifiedDefaultSkills(
  collected: CollectedVfs,
  packages: readonly DefaultSkillPackage[],
): Promise<CollectedVfs & { omittedDefaultSkills: string[] }> {
  const { skillNames, keys } = await findUnmodifiedDefaultSkills(collected.files, packages);
  if (keys.size === 0) {
    return { files: { ...collected.files }, index: { ...collected.index }, omittedDefaultSkills: [] };
  }
  const files: Record<string, Uint8Array> = {};
  const index: VfsIndex = {};
  for (const [key, bytes] of Object.entries(collected.files)) {
    if (keys.has(key)) continue;
    files[key] = bytes;
    if (key in collected.index) index[key] = collected.index[key];
  }
  return { files, index, omittedDefaultSkills: skillNames };
}

/** 撤销一批技能的本机「始终允许」权限授权（恢复覆盖技能代码时防继承旧信任）。 */
async function revokeSkillGrants(skillNames: Iterable<string>): Promise<void> {
  for (const name of skillNames) {
    try {
      await clearSkillGrant(name);
    } catch {
      // 权限清理失败或测试环境无 storage 时不阻断已完成的 VFS 写入。
    }
  }
}

/** VFS 文件的 mtime 索引：key（含 `vfs/` 前缀）→ 采集时的源 mtimeMs。随 payload
 *  一起保存（明文 payload 内），供恢复时做 path + mtime 的 last-write-wins。 */
export type VfsIndex = Record<string, number>;

/** 采集结果：VFS 文件（key 带 `vfs/` 前缀）+ 对应 mtime 索引。 */
export interface CollectedVfs {
  files: Record<string, Uint8Array>;
  index: VfsIndex;
}

/** 逐分类恢复结果，供 UI 反馈。 */
export interface VfsRestoreResult {
  /** 实际写入的文件数。 */
  written: number;
  /** 跳过的文件数（merge 的 LWW / 同名目录，以及任一模式下的受保护根条目）。 */
  skipped: number;
  /** replace 模式下被清空内容的 root 数（清内容、保留目录节点；非文件数）。 */
  cleared: number;
}

// ─── 写入决策（纯逻辑） ───
//
// VFS 是 IndexedDB 支撑的，不便在单测里跑；故把「该写哪些 / 跳过哪些 / 清空哪些
// root」的决策抽成不碰 IO 的纯函数（与会话源 planSessionWrites 同一思路），由
// restoreVfs 收集本地 mtime / 目录信息后调用并执行。

/** VFS 恢复的写入计划（key 含 `vfs/` 前缀；clearRoots 为待清空「内容」的绝对 root，
 *  执行层只清内容、保留目录节点）。 */
export interface VfsWritePlan {
  toWrite: string[];
  toSkip: string[];
  clearRoots: string[];
}

/**
 * 规划 VFS 恢复要做的写入。仅考虑落在 `targetRoots`（已规范化的绝对路径）前缀下的备份
 * 文件，并守两条「结构红线」：
 *
 * - **受保护根不可写**：任何路径正好等于某个受保护根（`isProtectedVfsRoot`，如
 *   `/workspaces`、技能 / 提示词根、VFS 根）的条目，两种模式都跳过——它们是「容器」，
 *   永远不能被当作文件写入。挡住构造 / 损坏包把目录写成文件。
 * - **本地同名目录不可覆写**：merge 下若某备份文件的目标路径在本地恰好是个目录
 *   （`localDirs` 含此绝对路径），跳过——`writeFile` 往目录路径写会抛错、且不该删用户
 *   的目录。replace 不需此项：根已整体清空，同名目录此刻已不存在。
 *
 * - `replace`：`clearRoots` = 全部 targetRoots（执行层清空其内容、保留节点），`toWrite`
 *   = 这些根下、且未触红线的全部备份文件。
 * - `merge`：本地缺失（`localMtimes` 无此 key）或备份更新（`backupMtimes` > 本地 mtime）
 *   → 写入，否则跳过。绝不删除本地多出来的文件。
 */
export function planVfsWrites(
  backupKeys: string[],
  backupMtimes: VfsIndex,
  localMtimes: Record<string, number>,
  localDirs: Set<string>,
  targetRoots: string[],
  strategy: RestoreStrategy,
): VfsWritePlan {
  const candidateKeys = backupKeys.filter(
    (key) => isVfsKey(key) && isUnderAnyRoot(vfsKeyToPath(key), targetRoots),
  );

  const toWrite: string[] = [];
  const toSkip: string[] = [];
  for (const key of candidateKeys) {
    const absPath = vfsKeyToPath(key);
    // 红线 1：受保护根本身永不可作为文件写入（两种模式）。
    if (isProtectedVfsRoot(absPath)) {
      toSkip.push(key);
      continue;
    }
    // 红线 2：本地同名目录，merge 不覆写（replace 已清空根，无需此判断）。
    if (strategy === 'merge' && localDirs.has(absPath)) {
      toSkip.push(key);
      continue;
    }
    if (strategy === 'replace') {
      toWrite.push(key);
      continue;
    }
    // merge：path + mtime last-write-wins。
    const localMtime = localMtimes[key];
    const backupMtime = backupMtimes[key];
    let shouldWrite: boolean;
    if (localMtime === undefined) {
      // 本地缺失 → 补入。
      shouldWrite = true;
    } else if (backupMtime === undefined) {
      // 本地已有、但备份没有可比的 mtime（异常 / 损坏包）→ 不敢覆盖更新的本地，跳过。
      shouldWrite = false;
    } else {
      // 本地与备份都有 mtime → 备份更新才覆盖。
      shouldWrite = backupMtime > localMtime;
    }
    if (shouldWrite) toWrite.push(key);
    else toSkip.push(key);
  }

  return {
    toWrite,
    toSkip,
    clearRoots: strategy === 'replace' ? [...targetRoots] : [],
  };
}

// ─── 源的公开 API（供顶层 collect / restore 编排调用） ───

/**
 * 采集给定 roots 下的全部常规文件及其 mtime。roots 应为绝对 VFS 路径（顶层据用户
 * 勾选的分类传入，如技能 / 提示词目录、`/workspaces`）。不存在的 root 静默跳过。
 * 可通过 `shouldSkip` 过滤不进备份的内部目录（如 `.context-archive`），跳过目录时直接剪枝不递归。
 */
export async function collectVfs(
  roots: string[],
  options?: { shouldSkip?: (absPath: string) => boolean },
): Promise<CollectedVfs> {
  const files: Record<string, Uint8Array> = {};
  const index: VfsIndex = {};
  const shouldSkip = options?.shouldSkip;

  const readRegularFile = async (absPath: string): Promise<void> => {
    try {
      const bytes = (await vfs.readFile(absPath)) as unknown as Uint8Array;
      const st = await vfs.stat(absPath);
      const key = vfsPathToKey(absPath);
      files[key] = bytes;
      index[key] = st.mtimeMs;
    } catch {
      // 单个文件在遍历与 read/stat 之间被并发删除 / 出错 → 跳过该文件，不让一个
      // 坏条目中断整次采集（与 vfs.walkFiles 跳过坏条目同理）。
    }
  };

  const visitPruned = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      names = await vfs.readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const absPath = dir === '/' ? `/${name}` : `${dir}/${name}`;
      if (shouldSkip?.(absPath)) continue;
      try {
        const st = await vfs.lstat(absPath);
        if (st.isDirectory()) {
          await visitPruned(absPath);
        } else if (st.isFile()) {
          const bytes = (await vfs.readFile(absPath)) as unknown as Uint8Array;
          const key = vfsPathToKey(absPath);
          files[key] = bytes;
          index[key] = st.mtimeMs;
        }
      } catch {
        // 坏条目 / 并发删除跳过
      }
    }
  };

  for (const rawRoot of roots) {
    const root = normalizePath(rawRoot);
    if (!(await vfs.exists(root))) continue;

    if (shouldSkip) {
      await visitPruned(root);
      continue;
    }

    const entries = await vfs.walkFiles(root);
    for (const { absPath } of entries) {
      await readRegularFile(absPath);
    }
  }

  return { files, index };
}

/**
 * 把采集到的 VFS 文件按策略写回。只处理 key 落在 `targetRoots` 前缀下的文件（顶层据
 * 用户勾选的分类传入要恢复的根）。决策由 `planVfsWrites` 给出，本函数负责收集本地
 * mtime 并执行计划。
 *
 * 已知限制：VFS 是多写者（页面 / agent / skill 都能写）。本函数不加锁，恢复期间若
 * 有并发写同一文件，可能发生竞态。恢复是用户在设置里主动发起的破坏性操作，由 UI
 * 层提示恢复期间不要同时进行对话 / 文件编辑；这与会话恢复的处理一致。
 */
export async function restoreVfs(
  files: Record<string, Uint8Array>,
  backupMtimes: VfsIndex,
  targetRoots: string[],
  strategy: RestoreStrategy,
  checkWrite?: (path: string) => Promise<void>,
): Promise<VfsRestoreResult> {
  const normRoots = targetRoots.map(normalizePath);
  const targetKeys = Object.keys(files).filter(
    (key) => isVfsKey(key) && isUnderAnyRoot(vfsKeyToPath(key), normRoots),
  );

  // 收集这些目标路径的本地状态：mtime（merge 比较用）+ 哪些在本地是目录（红线 2：
  // merge 不把文件写到本地目录路径上，否则 writeFile 抛错且会损坏目录）。
  const localMtimes: Record<string, number> = {};
  const localDirs = new Set<string>();
  for (const key of targetKeys) {
    const absPath = vfsKeyToPath(key);
    if (!(await vfs.exists(absPath))) continue;
    const st = await vfs.stat(absPath);
    if (st.isDirectory()) localDirs.add(absPath);
    else localMtimes[key] = st.mtimeMs;
  }

  const plan = planVfsWrites(Object.keys(files), backupMtimes, localMtimes, localDirs, normRoots, strategy);

  let cleared = 0;
  const affectedSkills = new Set<string>();
  try {
    for (const root of plan.clearRoots) {
      if (normalizePath(root) === SKILLS_ROOT && (await vfs.exists(SKILLS_ROOT))) {
        for (const name of await vfs.readdir(SKILLS_ROOT)) affectedSkills.add(name);
      }
      if (await clearDirContents(root)) cleared++;
    }
    for (const key of plan.toWrite) {
      const path = vfsKeyToPath(key);
      const skillName = skillNameFromPath(path);
      if (skillName) affectedSkills.add(skillName);
      const mtimeMs = backupMtimes[key];
      await vfs.writeFile(path, files[key],
        Number.isFinite(new Date(mtimeMs).getTime()) ? { mtimeMs } : undefined,
        checkWrite && (() => checkWrite(path)));
    }
  } finally {
    // 即使写入中途失败，也必须撤销已触及技能的旧「始终允许」授权，防半覆写代码继承旧信任。
    if (affectedSkills.size > 0) await revokeSkillGrants(affectedSkills);
  }

  return { written: plan.toWrite.length, skipped: plan.toSkip.length, cleared };
}

/** 清空一个目录的「内容」、保留目录节点本身（受保护根恒为目录，见 PROTECTED_VFS_ROOTS）。
 *  逐个删子项而非 rm 整个根。VFS 根 `/` 永不在此操作（守卫）。返回是否清了内容。 */
async function clearDirContents(root: string): Promise<boolean> {
  const norm = normalizePath(root);
  // VFS 根永不清空——它不是任何分类的合法清空目标，仅作兜底守卫。
  if (norm === '/') return false;
  if (!(await vfs.exists(norm))) return false;
  const names = await vfs.readdir(norm);
  for (const name of names) {
    await vfs.rm(`${norm}/${name}`, { recursive: true, force: true });
  }
  return true;
}
