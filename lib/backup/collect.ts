// 顶层备份编排：把三个源的采集结果 + manifest 组装成一个备份 zip。
//
// 本文件只做跨源编排与 manifest 组装，不碰任何后端细节——storage / sessions / vfs
// 的具体读取在各自 sources/*.ts 里。最终交给 archive.packArchive 打包（含可选加密）。

import { packArchive, type BackupBundle } from './archive';
import { collectStorage } from './sources/storage';
import { collectBrowserMcp } from './sources/browser-mcp';
import { collectSessions } from './sources/sessions';
import { collectLibrary } from './sources/library';
import { collectVfs, omitUnmodifiedDefaultSkills } from './sources/vfs';
import { collectTasks } from './sources/tasks';
import { defaultSkillPackages } from '@/lib/ai-config/bundled-skills';
import {
  PAYLOAD_FILES,
  sessionFileKey,
  SKILLS_PROMPTS_ROOTS,
  MEMORIES_ROOTS,
  LIBRARY_ROOTS,
  vfsKeyToPath,
  isUnderAnyRoot,
} from './payload-format';
import { isContextArchivePath, WORKSPACES_ROOT, workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import {
  BACKUP_FORMAT_VERSION,
  type BackupOptions,
  type BackupManifest,
} from './types';

const encoder = new TextEncoder();

/** 统计落在某个 root 前缀下的 VFS 文件数（key 含 `vfs/` 前缀）。 */
function countUnder(files: Record<string, Uint8Array>, roots: string[]): number {
  let n = 0;
  for (const key of Object.keys(files)) {
    if (isUnderAnyRoot(vfsKeyToPath(key), roots)) n++;
  }
  return n;
}

/**
 * 按用户选项创建一个备份，返回最终 zip 字节。
 *
 * 分类语义：`settings` / `credentials` 控制 storage 与浏览器 MCP 两部分；`sessions` 控制
 * 会话，其工作区文件由 `includeWorkspaces` 子选项额外控制；`skillsPrompts` 控制技能/提示词
 * VFS 子树（自动省略未改动的内置默认技能）；`tasks` 可由 `includeTaskRuns` 控制是否附带
 * 历史执行记录。`packArchive` 负责最终敲定加密状态（传 `password` 即加密）。
 */
export async function createBackup(options: BackupOptions): Promise<Uint8Array> {
  const cats = new Set(options.categories);
  const wantSettings = cats.has('settings');
  const wantCredentials = cats.has('credentials');
  const wantSessions = cats.has('sessions');
  const wantSkillsPrompts = cats.has('skillsPrompts');
  const wantMemories = cats.has('memories');
  const wantLibrary = cats.has('library');
  const wantTasks = cats.has('tasks');
  const wantWorkspaces = wantSessions && options.includeWorkspaces;
  const includeTaskRuns = options.includeTaskRuns !== false;
  const includeOAuthTokens = options.includeOAuthTokens !== false;

  const files: Record<string, Uint8Array> = {};

  // ─ storage & browser MCP ─
  const storage = await collectStorage({
    settings: wantSettings,
    credentials: wantCredentials,
    includeOAuthTokens,
  });
  if (storage.config) {
    files[PAYLOAD_FILES.config] = encoder.encode(JSON.stringify(storage.config));
  }
  if (wantSettings) {
    const browserMcp = await collectBrowserMcp();
    files[PAYLOAD_FILES.browserMcp] = encoder.encode(JSON.stringify(browserMcp));
  }
  if (storage.credentials && Object.keys(storage.credentials).length > 0) {
    files[PAYLOAD_FILES.credentials] = encoder.encode(JSON.stringify(storage.credentials));
  }

  // ─ sessions & tasks ─
  // 每个会话单独存为 payload/sessions/{id}.json，避免单个大文件。
  let sessionCount = 0;
  const taskData = wantTasks ? await collectTasks({ includeRuns: includeTaskRuns }) : undefined;
  if (taskData) files[PAYLOAD_FILES.tasks] = encoder.encode(JSON.stringify(taskData));
  const sessionIds: string[] = [];
  if (wantSessions) {
    const records = await collectSessions();
    sessionCount = records.length;
    for (const r of records) {
      sessionIds.push(r.id);
      files[sessionFileKey(r.id)] = encoder.encode(JSON.stringify(r));
    }
  }

  let favoriteCount = 0;
  let uploadsFileCount = 0;
  let workspaceFileCount: number | undefined;
  const vfsIndex: Record<string, number> = {};
  if (wantLibrary) {
    const { data, files: assets, uploads, workspaces } = await collectLibrary(
      options.includeWorkspaces,
      wantSessions ? sessionIds : undefined,
    );
    favoriteCount = data.favorites.length;
    files[PAYLOAD_FILES.library] = encoder.encode(JSON.stringify(data));
    uploadsFileCount = Object.keys(uploads.files).length;
    Object.assign(files, assets, uploads.files);
    Object.assign(vfsIndex, uploads.index);
    if (workspaces) {
      workspaceFileCount = Object.keys(workspaces.files).length;
      Object.assign(files, workspaces.files);
      Object.assign(vfsIndex, workspaces.index);
    }
  }

  // ─ vfs ─
  // 工作区按已备份会话 id 过滤并跳过 `.context-archive`，避免孤儿目录与压缩归档膨胀备份。
  const roots: string[] = [];
  if (wantSkillsPrompts) roots.push(...SKILLS_PROMPTS_ROOTS);
  if (wantMemories) roots.push(...MEMORIES_ROOTS);
  if (wantWorkspaces && !wantLibrary) roots.push(...sessionIds.map(workspaceRootForSession));
  let skillsPromptsFileCount = 0;
  let omittedDefaultSkills: string[] = [];
  let memoriesFileCount = 0;
  let workspacesFileCount = wantWorkspaces ? workspaceFileCount ?? 0 : 0;
  if (roots.length > 0) {
    const collected = await collectVfs(roots, { shouldSkip: isContextArchivePath });
    const processed = wantSkillsPrompts
      ? await omitUnmodifiedDefaultSkills(collected, defaultSkillPackages)
      : { ...collected, omittedDefaultSkills: [] };
    omittedDefaultSkills = processed.omittedDefaultSkills;
    Object.assign(files, processed.files);
    Object.assign(vfsIndex, processed.index);
    skillsPromptsFileCount = wantSkillsPrompts ? countUnder(processed.files, SKILLS_PROMPTS_ROOTS) : 0;
    memoriesFileCount = wantMemories ? countUnder(processed.files, MEMORIES_ROOTS) : 0;
    if (wantWorkspaces && !wantLibrary) workspacesFileCount = countUnder(processed.files, [WORKSPACES_ROOT]);
  }

  if (Object.keys(vfsIndex).length > 0) {
    files[PAYLOAD_FILES.vfsIndex] = encoder.encode(JSON.stringify(vfsIndex));
  }

  // ─ manifest（明文；packArchive 会覆盖 encrypted/encryption） ─
  const manifest: BackupManifest = {
    formatVersion: BACKUP_FORMAT_VERSION,
    app: 'cebian',
    appVersion: chrome.runtime.getManifest().version,
    createdAt: Date.now(),
    name: options.name,
    description: options.description,
    encrypted: false,
    categories: {
      sessions: { included: wantSessions, count: sessionCount, workspaces: wantWorkspaces },
      settings: wantSettings ? { included: true, hasBrowserMcp: true } : { included: false },
      credentials: wantCredentials
        ? { included: true, ...storage.credentialSummary }
        : { included: false },
      skillsPrompts: {
        included: wantSkillsPrompts,
        fileCount: skillsPromptsFileCount,
        ...(omittedDefaultSkills.length > 0 ? { omittedDefaultSkills } : {}),
      },
      memories: { included: wantMemories, fileCount: memoriesFileCount },
      ...(wantLibrary && { library: { included: true, count: favoriteCount, fileCount: uploadsFileCount, workspaceFileCount } }),
      ...(taskData && {
        tasks: {
          included: true,
          taskCount: taskData.tasks.length,
          runCount: taskData.runs.length,
          ...(includeTaskRuns ? {} : { includesRuns: false }),
        },
      }),
    },
    vfs: {
      ...(wantLibrary && { library: {
        roots: workspaceFileCount === undefined ? LIBRARY_ROOTS : [...LIBRARY_ROOTS, WORKSPACES_ROOT],
        fileCount: uploadsFileCount + (workspaceFileCount ?? 0),
      } }),
      ...(wantSkillsPrompts
        ? { skillsPrompts: { roots: SKILLS_PROMPTS_ROOTS, fileCount: skillsPromptsFileCount } }
        : {}),
      ...(wantMemories
        ? { memories: { roots: MEMORIES_ROOTS, fileCount: memoriesFileCount } }
        : {}),
      ...(wantWorkspaces
        ? { workspaces: { roots: [WORKSPACES_ROOT], fileCount: workspacesFileCount } }
        : {}),
    },
  };

  const bundle: BackupBundle = { manifest, files };
  return packArchive(bundle, options.password);
}
