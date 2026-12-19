// VFS 页内截图宿主：扩展页无法注入 content script，background 捕获可见区后经
// runtime 消息通知本页；宿主反向连接 EDIT_CAPTURE，在页内打开与网页一致的 canvas
// 标注编辑器，编辑结果沿既有截图协议回传侧边栏。网页截图路径不受影响。
import { initI18n, t } from '@/lib/i18n';
import { OPEN_VFS_CAPTURE_EDITOR, type OpenVfsCaptureEditor } from '@/lib/image-editor/protocol';
import { connectCaptureEditorHost } from '@/lib/image-editor/editor-host';
import { editImage } from '@/components/image-editor/session';

const languageReady = initI18n();

chrome.runtime.onMessage.addListener((message: OpenVfsCaptureEditor) => {
  if (message?.kind === OPEN_VFS_CAPTURE_EDITOR) {
    connectCaptureEditorHost({ editImage, languageReady, translate: t });
  }
});
