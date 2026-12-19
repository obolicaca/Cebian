// VFS 页内指针选取宿主：扩展页禁止 executeScript，选取器由 sidepanel 经
// runtime 消息启动，在本页直接调用与网页注入相同的页内函数（chrome.runtime 可用，
// 结果 / 取消消息沿既有通道回流 sidepanel）。main.tsx 副作用 import 注册，无需 React。
import { createPickerInPage, PICKER_START, PICKER_STOP, PICKER_ENTER_SANDBOX } from '@/lib/browser/element-picker';
import { isVfsPageUrl } from '@/lib/persistence/vfs-paths';

/** 宿主 → HTML 预览沙箱的选取指令桥（App 挂载时注册）；返回 false 表示当前没有沙箱预览。 */
type PreviewPickerBridge = (action: 'start' | 'stop', hint?: string) => boolean;
let previewBridge: PreviewPickerBridge | null = null;

/** App 注册沙箱选取桥；返回注销函数。 */
function registerPreviewBridge(bridge: PreviewPickerBridge): () => void {
  previewBridge = bridge;
  return () => {
    if (previewBridge === bridge) previewBridge = null;
  };
}

function onPickerMessage(msg: unknown, sender: chrome.runtime.MessageSender) {
  // 只认本扩展自身上下文发来的启动 / 停止消息；网页内容脚本与其他扩展一律忽略。
  if (sender.id !== chrome.runtime.id) return;
  const { type, iframeEnterHint } = (msg ?? {}) as { type?: string; iframeEnterHint?: string };
  if (type === PICKER_START) {
    createPickerInPage(iframeEnterHint ?? '');
    return;
  }
  if (type === PICKER_ENTER_SANDBOX) {
    // sidepanel 选取器点到预览 iframe：经页内桥把选取转进沙箱；无沙箱预览时回取消。
    const hint = typeof (msg as { hint?: unknown }).hint === 'string' ? (msg as { hint: string }).hint : '';
    if (previewBridge?.('start', hint) !== true) {
      chrome.runtime.sendMessage({ type: 'cebian:picker-cancel' }).catch(() => {});
    }
    return;
  }
  if (type === PICKER_STOP) {
    previewBridge?.('stop');
    const cleanup = (window as any).__cebianPickerCleanup;
    if (typeof cleanup === 'function') {
      cleanup();
      return;
    }
    // 钩子缺失（上一次会话崩溃）时兜底移除残留，避免留下十字光标。
    document.getElementById('cebian-picker-host')?.remove();
    document.getElementById('cebian-picker-cursor')?.remove();
  }
}

// 防御：宿主只应在 VFS 页注册（isVfsPageUrl 以当前页 URL 判定），误挂载到其他页时不抢消息。
if (isVfsPageUrl(location.href)) {
  chrome.runtime.onMessage.addListener(onPickerMessage);
}

export { registerPreviewBridge };
