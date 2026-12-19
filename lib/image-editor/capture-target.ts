// 截图目标的纯判定：background 选目标、侧边栏禁用整页模式共用，不含 IO。
import type { CaptureMode } from './protocol';
// VFS 页判定统一走 lib/persistence/vfs-paths（跨票共用的单一判定处）。
import { isVfsPageUrl } from '@/lib/persistence/vfs-paths';

/** 该截图模式在该目标上不可用时，返回可展示原因的 i18n key；可用返回 undefined。
 *  整页长截图依赖 debugger 与脚本注入，扩展页两者都不允许。 */
function screenshotModeUnavailable(mode: CaptureMode, vfsTarget: boolean): 'chat.composer.screenshotFullPageVfsUnavailable' | undefined {
  return mode === 'fullPage' && vfsTarget ? 'chat.composer.screenshotFullPageVfsUnavailable' : undefined;
}

export { isVfsPageUrl, screenshotModeUnavailable };
