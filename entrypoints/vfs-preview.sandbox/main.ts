/**
 * VFS HTML 预览的沙箱代理页——外层 iframe。
 *
 * 为什么需要它：扩展页（vfs.html）的 CSP 是 `script-src 'self'`，srcdoc / blob iframe 都会
 * 继承这条策略，AI 生成的 HTML 里的内联 `<script>` 和 CDN 脚本全部会被拦。本页通过 WXT 的
 * `*.sandbox/` 约定进入 manifest `sandbox.pages`，拥有不透明 origin 与放宽的 sandbox CSP
 * （见 wxt.config.ts），拿不到 `chrome.*` 与扩展存储；用户文件在这里的内层 iframe 中渲染。
 *
 * 关键平台约束：manifest sandbox 页是不透明 origin，父页**拿不到**内层 iframe 的文档
 * （`contentDocument` 恒为 null——内层即使带 `allow-same-origin`，继承的也是父页的不透明
 * origin）。因此选区中继 / 编辑序列化 / 指针选取不能由本页直接操作内层 DOM，而是把一段
 * 引导脚本（inner-bootstrap.js，经 ?raw 原样注入）放进内层文档自行运行，结果经
 * postMessage 交给本页转发宿主。
 *
 * 协议消息：
 *   1. 本页加载完成 → 向宿主发 `{ type: 'vfs-preview-ready' }`；
 *   2. 宿主回 `{ type: 'vfs-preview-render', html, editable? }` → 本页创建 / 替换内层
 *      srcdoc iframe；editable 时去掉脚本执行权限并开启 contenteditable（干净副本）。
 *   3. 编辑态下内容变化 → 内层引导脚本序列化全文（剥掉引导脚本自身）→ 本页转发
 *      `{ type: 'vfs-preview-edit', html }` 给宿主。
 *   4. 编辑态下 Ctrl+点击链接 → `{ type: 'vfs-preview-open-link', href }`。
 *   5. 划词选区变化 → 本页转发 `vfs-preview-selection`（文本 + 首末行矩形，内层视口坐标）。
 *   6. 宿主发 `vfs-preview-picker-start/stop` → 本页转给内层引导脚本运行指针选取，结果 /
 *      取消经 `vfs-preview-picker-result/cancel` 回传（协议见 lib/ui/vfs-preview-protocol）。
 * 本页只接受 `event.source === window.parent`（宿主）或内层 contentWindow 的消息；
 * 内层只接受来自本页（parent）的指令。两侧都不信任其他窗口。
 */

import {
  VFS_PREVIEW_PICKER_CANCEL,
  VFS_PREVIEW_PICKER_START,
  VFS_PREVIEW_PICKER_STOP,
  isPreviewPickMessage,
  isPreviewSelectionMessage,
} from '@/lib/ui/vfs-preview-protocol';
import innerBootstrapSource from './inner-bootstrap.js?raw';

interface RenderMessage {
  type: 'vfs-preview-render';
  html: string;
  editable?: boolean;
}

/** 内层 iframe 的 sandbox 令牌。注意 `allow-same-origin` 在这里并不能放宽任何东西：
 *  sandbox 标志沿 frame 树只能收紧——本页自身已被 manifest 的 sandbox CSP 与宿主 iframe 的
 *  sandbox 属性剥掉 origin，内层继承的不透明 origin 使 `localStorage` / `document.cookie`
 *  等存储 API 抛 SecurityError，父页也拿不到内层文档。
 *  不给 `allow-top-navigation`，预览内容不能劫持整个标签页；`allow-popups` 不带
 *  `-to-escape-sandbox`，弹出的窗口继承同样的沙箱限制。
 *
 *  编辑态沿用同一令牌——Chromium 对不带 allow-scripts 的 sandbox iframe
 *  会拦掉**所有**脚本执行（包括我们注入的引导脚本本身，实测确认），因此「禁脚本」不能
 *  靠摘令牌实现。改为：引导脚本（解析期第一个运行）第一时间给文档注入
 *  `<meta http-equiv="Content-Security-Policy" content="script-src 'none'">`，
 *  拦掉其后所有用户脚本（实测解析期生效）；designMode / 事件监听 / 序列化在引导内完成。
 *  引导脚本插在 <html> 开标签后（文档最前），<head> 前的裸脚本也在其后；仅当用户
 *  HTML 在 <html> 标签之前就写脚本（非规范文档）才可能抢先——平台约束下的最优保真。 */
const INNER_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-modals allow-popups';

let inner: HTMLIFrameElement | null = null;

function post(message: unknown): void {
  window.parent.postMessage(message, '*');
}

function postToInner(message: unknown): void {
  inner?.contentWindow?.postMessage(message, '*');
}

/** 把引导脚本注入用户 HTML：插到 <html> 开标签之后（文档最前，先于 <head> 前的
 *  裸脚本运行——编辑态的禁脚本 CSP 必须赶在所有用户脚本之前生效）；无 <html> 则
 *  退到 <head> 最前，再无则整篇 prepend。`</script` 转义防止字面量提前闭合脚本标签。 */
function injectBootstrap(html: string, editable: boolean): string {
  const source = '(' + innerBootstrapSource + ')(' + (editable ? 'true' : 'false') + ');';
  const tag = '<script id="cebian-vfs-bootstrap">' + source.replace(/<\/script/gi, '<\\/script') + '</script>';
  const htmlMatch = html.match(/<html[^>]*>/i);
  if (htmlMatch && htmlMatch.index !== undefined) {
    const at = htmlMatch.index + htmlMatch[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  const headMatch = html.match(/<head[^>]*>/i);
  if (headMatch && headMatch.index !== undefined) {
    const at = headMatch.index + headMatch[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  return tag + html;
}

function render(html: string, editable: boolean): void {
  // 每次渲染都换一个新 iframe：srcdoc 重新赋值在部分浏览器上不会重置内层脚本状态。
  inner?.remove();
  inner = document.createElement('iframe');
  inner.setAttribute('sandbox', INNER_SANDBOX);
  inner.srcdoc = injectBootstrap(html, editable);
  document.body.appendChild(inner);
}

function isRenderMessage(data: unknown): data is RenderMessage {
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as RenderMessage).type === 'vfs-preview-render' &&
    typeof (data as RenderMessage).html === 'string'
  );
}

window.addEventListener('message', (event: MessageEvent) => {
  // 不透明 origin 下 event.origin 恒为 'null'，无法用于鉴权；event.source 是不可伪造的窗口引用。
  if (event.source === window.parent) {
    if (isRenderMessage(event.data)) {
      render(event.data.html, event.data.editable === true);
      return;
    }
    const data = event.data as { type?: unknown } | null;
    if (data?.type === VFS_PREVIEW_PICKER_START || data?.type === VFS_PREVIEW_PICKER_STOP) {
      postToInner(event.data);
    }
    return;
  }
  if (inner && event.source === inner.contentWindow) {
    const data = event.data;
    // 内层 → 宿主：只转发协议内的消息，其余一律丢弃（防内层伪造宿主指令）。
    if (isPreviewSelectionMessage(data) || isPreviewPickMessage(data)
      || (data as { type?: unknown })?.type === VFS_PREVIEW_PICKER_CANCEL
      || (data as { type?: unknown })?.type === 'vfs-preview-edit'
      || (data as { type?: unknown })?.type === 'vfs-preview-open-link') {
      post(data);
    }
  }
});

// targetOrigin 只能用 '*'：本页拿不到 chrome.runtime，不知道宿主的 chrome-extension:// origin。
// 宿主侧会校验 event.source 是它自己创建的 iframe，这条 ready 通知本身不携带任何数据。
window.parent.postMessage({ type: 'vfs-preview-ready' }, '*');
