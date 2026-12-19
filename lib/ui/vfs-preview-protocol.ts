// VFS HTML 预览沙箱 ↔ 宿主的中继协议（划词工具条 + 指针选取）。
//
// 沙箱页拿不到 chrome.*，一切交互经 postMessage 中继：选区（文本 + 首末行矩形）与
// 指针选取（元素描述 + 矩形 / 取消）由沙箱上报，宿主换算成自己的视口坐标后复用
// 既有工具条 / 选取结果管线。坐标契约：沙箱上报的矩形一律是「外层沙箱 iframe 视口」
// 坐标（内层 iframe 铺满沙箱页，内层视口坐标即外层坐标）。

/** 宿主 → 沙箱：启动指针选取（hint 为已翻译的提示文案）。 */
const VFS_PREVIEW_PICKER_START = 'vfs-preview-picker-start';
/** 宿主 → 沙箱：静默拆除选取 overlay。 */
const VFS_PREVIEW_PICKER_STOP = 'vfs-preview-picker-stop';
/** 沙箱 → 宿主：选区更新（collapsed / 空文本表示收起）。 */
const VFS_PREVIEW_SELECTION = 'vfs-preview-selection';
/** 沙箱 → 宿主：选中了一个元素。 */
const VFS_PREVIEW_PICKER_RESULT = 'vfs-preview-picker-result';
/** 沙箱 → 宿主：用户取消选取（Esc / 右键）。 */
const VFS_PREVIEW_PICKER_CANCEL = 'vfs-preview-picker-cancel';

/** 视口矩形（沙箱外层 iframe 坐标系）。 */
interface PreviewRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 沙箱上报的选区快照。 */
interface PreviewSelection {
  text: string;
  first: PreviewRect;
  last: PreviewRect;
}

/** 沙箱上报的选取结果（与网页选取器的字段同形，rect 为 x/y/width/height）。 */
interface PreviewPick {
  selector: string;
  tagName: string;
  path: string;
  attributes: Record<string, string>;
  textContent?: string;
  rect: { x: number; y: number; width: number; height: number };
}

function isRect(value: unknown): value is PreviewRect {
  if (typeof value !== 'object' || value === null) return false;
  const rect = value as Record<string, unknown>;
  return ['left', 'top', 'width', 'height'].every(key =>
    typeof rect[key] === 'number' && Number.isFinite(rect[key]));
}

/** 选区消息：空文本 = 收起；非空文本必带首末行矩形（两个变体互斥）。 */
type PreviewSelectionMessage =
  | { type: typeof VFS_PREVIEW_SELECTION; text: string; first: PreviewRect; last: PreviewRect }
  | { type: typeof VFS_PREVIEW_SELECTION; text: string; first?: undefined; last?: undefined };

/** 选区消息守卫：空文本 = 收起（矩形可省略）；非空文本必须带合法首末行矩形。 */
function isPreviewSelectionMessage(value: unknown): value is PreviewSelectionMessage {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Record<string, unknown>;
  if (message.type !== VFS_PREVIEW_SELECTION || typeof message.text !== 'string') return false;
  if (!message.text.trim()) return true;
  return isRect(message.first) && isRect(message.last);
}

/** 选取结果守卫。 */
function isPreviewPickMessage(value: unknown): value is { type: typeof VFS_PREVIEW_PICKER_RESULT } & PreviewPick {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Record<string, unknown>;
  if (message.type !== VFS_PREVIEW_PICKER_RESULT) return false;
  if (typeof message.selector !== 'string' || typeof message.tagName !== 'string' || typeof message.path !== 'string') return false;
  if (typeof message.attributes !== 'object' || message.attributes === null) return false;
  if (message.textContent !== undefined && typeof message.textContent !== 'string') return false;
  const rect = message.rect as Record<string, unknown> | undefined;
  return typeof rect === 'object' && rect !== null &&
    ['x', 'y', 'width', 'height'].every(key => typeof rect[key] === 'number' && Number.isFinite(rect[key]));
}

/** 矩形平移（沙箱 iframe 视口 → 宿主视口）。 */
function translateRect(rect: PreviewRect, dx: number, dy: number): PreviewRect {
  return { ...rect, left: rect.left + dx, top: rect.top + dy };
}

export {
  VFS_PREVIEW_PICKER_START,
  VFS_PREVIEW_PICKER_STOP,
  VFS_PREVIEW_SELECTION,
  VFS_PREVIEW_PICKER_RESULT,
  VFS_PREVIEW_PICKER_CANCEL,
  isPreviewSelectionMessage,
  isPreviewPickMessage,
  translateRect,
};
export type { PreviewRect, PreviewSelection, PreviewPick, PreviewSelectionMessage };
