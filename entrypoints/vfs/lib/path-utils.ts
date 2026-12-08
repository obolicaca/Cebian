import { normalizePath } from '@/lib/persistence/vfs';
import { WORKSPACES_ROOT } from '@/lib/persistence/vfs-paths';
import { isValidSessionId } from '@/lib/utils';
import type { DualViewType, FileMedia } from '../types';
import { parentOf } from '@/lib/ui/vfs-file-display';

/** 该文件是否同时拥有渲染态与源码态（预览 / 源码切换的唯一判定处）。 */
function dualViewTypeOf(media: FileMedia): DualViewType | null {
  return media.type === 'markdown' || media.type === 'html' || media.type === 'svg' || media.type === 'structured' ? media.type : null;
}

function getHashPath(): string {
  // 去掉开头的 `#`
  const raw = window.location.hash.slice(1);
  try {
    return normalizePath(decodeURIComponent(raw) || '/');
  } catch {
    // 畸形的 % 编码会让 decodeURIComponent 抛 URIError；首屏渲染期间抛出会整页白屏，回落到根目录。
    return '/';
  }
}

function navigateTo(path: string) {
  window.location.hash = '#' + encodeURIComponent(path);
}

/** 当前路径是否正好是工作区根 `/workspaces`——此时目录列表的子项都是会话 UUID，
 *  需要翻译成「会话标题 · 日期」。 */
function isWorkspacesRoot(p: string): boolean {
  return p === WORKSPACES_ROOT;
}

/** 若 `p` 正好是某个会话工作区目录（`/workspaces/<uuid>`，父目录正好是工作区根），
 *  返回该 `<uuid>` 段，用于渲染目录顶部信息条；否则返回 null（更深的子目录不算）。 */
function workspaceUuidOf(p: string): string | null {
  return parentOf(p) === WORKSPACES_ROOT ? (p.split('/').pop() ?? null) : null;
}

/** 若 `p` 位于某个会话工作区之下（`/workspaces/<uuid>` 或其任意深度的子路径），返回
 *  该 `<uuid>` 段，用于面包屑把 UUID 翻译成会话标题。工作区根本身、其他路径、以及
 *  `/workspaces/` 下第一段不是合法会话 ID 的路径（如直接放在那里的文件）都返回 null。 */
function sessionUuidOf(p: string): string | null {
  if (!p.startsWith(WORKSPACES_ROOT + '/')) return null;
  const first = p.slice(WORKSPACES_ROOT.length + 1).split('/')[0];
  return isValidSessionId(first) ? first : null;
}

export {
  dualViewTypeOf,
  getHashPath,
  isWorkspacesRoot,
  navigateTo,
  sessionUuidOf,
  workspaceUuidOf,
};

export { CODE_LANG, MAX_PREVIEW_BYTES, classifyFile, codeLanguageOf, fileExtension, parentOf, pickFileIcon } from '@/lib/ui/vfs-file-display';
