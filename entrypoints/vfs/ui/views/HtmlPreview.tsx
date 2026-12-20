import { useLayoutEffect, useRef } from 'react';
import { supportsHtmlPreviewScripts } from '../../lib/preview-capabilities';
import {
  VFS_PREVIEW_PICKER_CANCEL,
  VFS_PREVIEW_PICKER_RESULT,
  VFS_PREVIEW_PICKER_START,
  VFS_PREVIEW_PICKER_STOP,
  VFS_PREVIEW_SELECTION,
  isPreviewPickMessage,
  isPreviewSelectionMessage,
  translateRect,
  type PreviewPick,
  type PreviewSelection,
} from '@/lib/ui/vfs-preview-protocol';

/** 沙箱代理页地址（`entrypoints/vfs-preview.sandbox/` → manifest `sandbox.pages`）。 */
const SANDBOX_URL = browser.runtime.getURL('/vfs-preview.html' as never);

/** 宿主 iframe 的 sandbox 令牌：不给 `allow-same-origin`，这样即使在不支持 manifest sandbox
 *  的浏览器里加载了代理页，它也拿不到扩展 origin。 */
const HOST_SANDBOX = 'allow-scripts allow-forms allow-modals allow-popups';

/** HTML 预览：填满主区域。
 *
 *  Chromium 下走双层 iframe——本组件只持有外层沙箱代理页，代理页加载后发 ready，本组件
 *  收到即把 HTML postMessage 过去，由代理页创建内层 srcdoc iframe（见 vfs-preview.sandbox/main.ts）。
 *  App 在每次导航时都会经过 loading 态，所以换文件必然重新挂载本组件、代理页整页重载；
 *  `html` 变化时重发只是为同槽位复用留的口子。
 *
 *  握手可靠性的两个要点：
 *   1. 监听器先装、再给 iframe 赋 `src`。iframe 一旦带 src 提交就开始加载，代理页只发一次
 *      ready；若监听器在 passive effect 里才装，本地扩展页足够快时可能永久错过。
 *   2. 每次收到 ready 都重发当前 HTML，而不是记一个只能从 false 变 true 的布尔：代理页
 *      自发重载后会再发一次 ready，这时也要重新投喂。
 *
 *  Firefox 不支持 manifest `sandbox.pages`，代理页会以扩展 origin 运行、脚本又被扩展页 CSP
 *  拦掉——干脆不走代理，直接用一个无脚本的 srcdoc iframe 做静态渲染。 */
interface HtmlPreviewProps {
  html: string;
  title: string;
  /** 编辑态：沙箱内渲染禁脚本干净副本并开启 contenteditable，改动经 onEdit 回传。 */
  editable?: boolean;
  onEdit?: (html: string) => void;
  /** Ctrl+点击链接时打开（编辑态普通点击不跳转）。 */
  onOpenLink?: (href: string) => void;
  /** 沙箱内划词中继：矩形已换算成宿主视口坐标；null 表示收起。 */
  onPreviewSelect?: (selection: PreviewSelection | null) => void;
  /** 沙箱内指针选取结果（rect 已换算成宿主视口坐标）。 */
  onPreviewPick?: (pick: PreviewPick) => void;
  /** 沙箱内指针选取被用户取消（Esc）。 */
  onPreviewPickCancel?: () => void;
  /** 非空时请求沙箱启动指针选取；变回 undefined 时静默拆除。 */
  pickerRequest?: { hint: string } | null;
}

function HtmlPreview({ html, title, editable = false, onEdit, onOpenLink, onPreviewSelect, onPreviewPick, onPreviewPickCancel, pickerRequest }: HtmlPreviewProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const htmlRef = useRef(html);
  const readyRef = useRef(false);
  const editableRef = useRef(editable);
  const onEditRef = useRef(onEdit);
  const onOpenLinkRef = useRef(onOpenLink);
  const onPreviewSelectRef = useRef(onPreviewSelect);
  const onPreviewPickRef = useRef(onPreviewPick);
  const onPreviewPickCancelRef = useRef(onPreviewPickCancel);
  const pickerRequestRef = useRef(pickerRequest);
  // 记录最近一次由沙箱回传的 HTML 与上次下发的 editable，仅两者均未变化时跳过重载
  // （避免布尔标记在同内容回声下卡死，导致后续真实外部更新或只读切换被吞掉）。
  const lastEmittedHtmlRef = useRef<string | null>(null);
  const lastRenderedEditableRef = useRef(editable);
  htmlRef.current = html;
  editableRef.current = editable;
  onEditRef.current = onEdit;
  onOpenLinkRef.current = onOpenLink;
  onPreviewSelectRef.current = onPreviewSelect;
  onPreviewPickRef.current = onPreviewPick;
  onPreviewPickCancelRef.current = onPreviewPickCancel;
  pickerRequestRef.current = pickerRequest;

  const postToSandbox = (message: unknown) => {
    frameRef.current?.contentWindow?.postMessage(message, '*');
  };

  useLayoutEffect(() => {
    if (!supportsHtmlPreviewScripts) return;
    const frame = frameRef.current;
    if (!frame) return;
    const send = () => {
      // targetOrigin 只能是 '*'：沙箱页 origin 不透明，没有可指定的值；收件方是我们自己创建的窗口。
      lastEmittedHtmlRef.current = null;
      lastRenderedEditableRef.current = editableRef.current;
      frame.contentWindow?.postMessage({ type: 'vfs-preview-render', html: htmlRef.current, editable: editableRef.current }, '*');
      // 沙箱自发重载后选取态已丢失：宿主若仍在选取，重新下发启动。
      if (pickerRequestRef.current) {
        frame.contentWindow?.postMessage({ type: VFS_PREVIEW_PICKER_START, hint: pickerRequestRef.current.hint }, '*');
      }
    };
    const onMessage = (event: MessageEvent) => {
      // 只认自己那个 iframe 发来的消息；不透明 origin 下 event.origin 是 'null'，不能用于鉴权。
      if (event.source !== frame.contentWindow) return;
      const data = event.data as { type?: unknown; html?: unknown; href?: unknown } | null;
      if (data?.type === 'vfs-preview-ready') {
        readyRef.current = true;
        send();
      } else if (data?.type === 'vfs-preview-edit' && typeof data.html === 'string') {
        lastEmittedHtmlRef.current = data.html;
        onEditRef.current?.(data.html);
      } else if (data?.type === 'vfs-preview-open-link' && typeof data.href === 'string') {
        onOpenLinkRef.current?.(data.href);
      } else if (isPreviewSelectionMessage(data)) {
        // 沙箱视口 → 宿主视口：加 iframe 自身偏移。
        const offset = frame.getBoundingClientRect();
        if (!data.first || !data.last) {
          onPreviewSelectRef.current?.(null);
        } else {
          onPreviewSelectRef.current?.({
            text: data.text,
            first: translateRect(data.first, offset.left, offset.top),
            last: translateRect(data.last, offset.left, offset.top),
          });
        }
      } else if (isPreviewPickMessage(data)) {
        const offset = frame.getBoundingClientRect();
        onPreviewPickRef.current?.({
          ...data,
          rect: {
            x: data.rect.x + Math.round(offset.left),
            y: data.rect.y + Math.round(offset.top),
            width: data.rect.width,
            height: data.rect.height,
          },
        });
      } else if (data?.type === VFS_PREVIEW_PICKER_CANCEL) {
        onPreviewPickCancelRef.current?.();
      }
    };
    window.addEventListener('message', onMessage);
    // 监听器已就位，现在才开始加载代理页。
    frame.src = SANDBOX_URL;
    return () => {
      window.removeEventListener('message', onMessage);
      readyRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    if (!supportsHtmlPreviewScripts || !readyRef.current) return;
    if (html === lastEmittedHtmlRef.current && editable === lastRenderedEditableRef.current) {
      return;
    }
    lastEmittedHtmlRef.current = null;
    lastRenderedEditableRef.current = editable;
    frameRef.current?.contentWindow?.postMessage({ type: 'vfs-preview-render', html, editable }, '*');
  }, [html, editable]);

  // 指针选取的启动 / 拆除指令（沙箱未就绪时由 ready 握手补发）。
  useLayoutEffect(() => {
    if (!supportsHtmlPreviewScripts || !readyRef.current) return;
    postToSandbox(pickerRequest
      ? { type: VFS_PREVIEW_PICKER_START, hint: pickerRequest.hint }
      : { type: VFS_PREVIEW_PICKER_STOP });
  }, [pickerRequest]);

  const className = 'absolute inset-0 w-full h-full border-0 bg-white';
  if (!supportsHtmlPreviewScripts) {
    return <iframe title={title} sandbox="" srcDoc={html} className={className} />;
  }
  return <iframe ref={frameRef} title={title} sandbox={HOST_SANDBOX} className={className} />;
}

export { HtmlPreview };
