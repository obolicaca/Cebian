// 将录制 HAR 和用户确认上传的目录写入会话工作区。
// 未派发的消息通过返回的路径清理已有写入。

import type { Attachment, RecordingAttachment } from '@/lib/agent/attachments';
import { RECORDING_HAR_DIR } from '@/lib/recorder/constants';
import { vfs } from '@/lib/persistence/vfs';
import { workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { isValidSessionId, randomId } from '@/lib/utils';
import { sessionStore } from './session-store';
import { LIBRARY_IMPORT_DIR, FOLDER_UPLOAD_DIR } from '@/lib/agent/folder-attachment';
import { saveFolderAttachment } from './folder-attachments';

/** 发送准备结果：替换后的附件及本次新建的工作区绝对路径。 */
interface SavedTurnAttachments {
  attachments: Attachment[];
  written: string[];
}

/**
 * 正在写的 HAR 路径（同步占位）。同一份录制被重复提交（重放的 IPC 等）时，后一次换个名字，
 * 不覆盖、更不会在被拒绝后删掉前一条消息指向的文件。
 */
const reservedPaths = new Set<string>();

/** 文件名只保留安全字符（名字由侧边栏生成，这里再守一道，不让它跳出目录）。 */
function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  return base.replace(/[^\w.-]/g, '_').replace(/^\.+/, '') || 'recording.har';
}

/** 给文件名加一段随机后缀（放在扩展名前）。 */
function withSuffix(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  const suffix = `-${randomId(6, 16)}`;
  return dot > 0 ? `${fileName.slice(0, dot)}${suffix}${fileName.slice(dot)}` : `${fileName}${suffix}`;
}

/** 换名的尝试上限（随机后缀几乎不会撞，到上限说明有异常，按写入失败处理）。 */
const RESERVE_ATTEMPTS = 20;

/**
 * 选一个没被占用、也不存在的相对路径并占位：先试原名，再试随机后缀，每个候选都在 await
 * 之前同步占位、再查 VFS，冲突就放掉自己的占位换下一个。
 */
async function reserveHarPath(root: string, fileName: string): Promise<string> {
  for (let attempt = 0; attempt < RESERVE_ATTEMPTS; attempt++) {
    const relative = `${RECORDING_HAR_DIR}/${attempt === 0 ? fileName : withSuffix(fileName)}`;
    const full = `${root}/${relative}`;
    if (reservedPaths.has(full)) continue;
    reservedPaths.add(full);
    let taken: boolean;
    try {
      taken = await vfs.exists(full);
    } catch (err) {
      reservedPaths.delete(full);
      throw err;
    }
    if (!taken) return relative;
    reservedPaths.delete(full);
  }
  throw new Error(`no free HAR file name for ${fileName}`);
}

async function saveHar(sessionId: string, attachment: RecordingAttachment, written: string[]): Promise<RecordingAttachment> {
  // harPath / harFailed 只由这里决定，不信任传进来的值
  const { har, harPath: _harPath, harFailed: _harFailed, ...rest } = attachment;
  if (!har) return rest;
  // 会话 id 拼进路径，不合法（不是 UUID）就不写，免得跳出 /workspaces/
  if (!isValidSessionId(sessionId)) {
    console.warn('[recording] invalid session id, HAR not saved:', sessionId);
    return { ...rest, harFailed: true };
  }
  const root = workspaceRootForSession(sessionId);
  let harPath: string | undefined;
  try {
    harPath = await reserveHarPath(root, safeFileName(har.name));
    await vfs.writeFile(`${root}/${harPath}`, har.json);
    written.push(`${root}/${harPath}`);
    return { ...rest, harPath };
  } catch (err) {
    console.warn('[recording] failed to save HAR:', err);
    return { ...rest, harFailed: true };
  } finally {
    if (harPath) reservedPaths.delete(`${root}/${harPath}`);
  }
}

/** 持久化需要工作区存储的附件，保留其余附件与原顺序。 */
async function saveTurnAttachments(sessionId: string, attachments: Attachment[]): Promise<SavedTurnAttachments> {
  const written: string[] = [];
  const saved: Attachment[] = [];
  try {
    for (const attachment of attachments) {
      if (attachment.type === 'folder') saved.push(await saveFolderAttachment(sessionId, attachment, written));
      else if (attachment.type === 'recording') saved.push(await saveHar(sessionId, attachment, written));
      else saved.push(attachment);
    }
    return { attachments: saved, written };
  } catch (error) {
    await discardTurnAttachmentPaths(sessionId, written);
    throw error;
  }
}

/** 清理未发送消息的附件路径，仅处理本会话的录制文件或上传目录。 */
async function discardTurnAttachmentPaths(sessionId: string, written: string[]): Promise<void> {
  if (written.length === 0 || !isValidSessionId(sessionId)) return;
  const root = workspaceRootForSession(sessionId);
  const dir = `${root}/${RECORDING_HAR_DIR}/`;
  const paths = written.filter((path) => path.startsWith(dir) && !path.slice(dir.length).includes('/'));
  const uploads = `${root}/${FOLDER_UPLOAD_DIR}/`;
  const imports = `${root}/${LIBRARY_IMPORT_DIR}/`;
  const folders = written.filter(path => [uploads, imports].some(prefix => path.startsWith(prefix) && isValidSessionId(path.slice(prefix.length))));
  try {
    await Promise.all([
      ...paths.map((path) => vfs.rm(path, { force: true })),
      ...folders.map((path) => vfs.rm(path, { recursive: true, force: true })),
    ]);
    if (!(await sessionStore.loadMeta(sessionId))) await vfs.rm(root, { recursive: true, force: true });
  } catch (err) {
    console.warn('[recording] failed to discard HAR:', err);
  }
}

// ─── 公开 API ───

export { saveTurnAttachments, discardTurnAttachmentPaths };
