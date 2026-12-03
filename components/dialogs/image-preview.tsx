import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { createLucideIcon } from 'lucide-react';
import { saveDownload } from '@/lib/browser/downloads';
import { toast } from 'sonner';
import { DialogClose, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useChatAppearance } from '@/hooks/useChatAppearance';
import { chatAppearanceStyle } from '@/lib/ui/chat-appearance';
import { closeDialog } from '@/lib/ui/dialog';
import { imageClosePath, imageDownloadPath } from '@/lib/ui/image-action-icons';
import { t } from '@/lib/i18n';

interface IImagePreviewDialogOptions {
  src: string;
  alt?: string;
  onEdit?: () => void;
  downloadName?: string;
  /** 标记 `src` 是 dialog 自己应当负责清理的 blob URL（典型来自 VFS 内联图片
   *  点击预览路径）。dialog 卸载或 src 变化时自动 `URL.revokeObjectURL`，避免
   *  长会话里反复点开预览造成的累积内存占用。 */
  revokeSrcOnUnmount?: boolean;
}

const MAX_PREVIEW_ZOOM = 8;
const WHEEL_ZOOM_SENSITIVITY = 0.002;

const ImageCloseIcon = createLucideIcon('ImageClose', [['path', { d: imageClosePath, key: 'close' }]]);
const ImageDownloadIcon = createLucideIcon('ImageDownload', [['path', { d: imageDownloadPath, key: 'download' }]]);

function ImagePreviewViewport({ src, alt }: { src: string; alt: string }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const anchor = useRef<{ x: number; y: number; u: number; v: number } | null>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [image, setImage] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState(1);

  const fit = image.width && image.height
    ? Math.min(1, viewport.width / image.width, viewport.height / image.height)
    : 0;
  const width = image.width * fit * zoom;
  const height = image.height * fit * zoom;
  const canPan = width > viewport.width || height > viewport.height;

  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      setViewport({ width: element.offsetWidth, height: element.offsetHeight });
    });
    observer.observe(element, { box: 'border-box' });
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const element = viewportRef.current;
    const img = imageRef.current;
    if (!element || !img || !width || !height) return;

    const zoomAtPointer = (event: WheelEvent) => {
      if (!event.deltaY || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      let delta = event.deltaY;
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= 16;
      if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= element.clientHeight;
      const next = Math.max(1, Math.min(MAX_PREVIEW_ZOOM, zoom * Math.exp(-delta * WHEEL_ZOOM_SENSITIVITY)));
      if (next === zoom) return;
      const bounds = img.getBoundingClientRect();
      anchor.current = {
        x: event.clientX,
        y: event.clientY,
        u: (event.clientX - bounds.left) / bounds.width,
        v: (event.clientY - bounds.top) / bounds.height,
      };
      setZoom(next);
    };

    element.addEventListener('wheel', zoomAtPointer, { passive: false });
    return () => element.removeEventListener('wheel', zoomAtPointer);
  }, [width, height, zoom]);

  useLayoutEffect(() => {
    const element = viewportRef.current;
    const img = imageRef.current;
    const point = anchor.current;
    anchor.current = null;
    if (!element || !img || !point) return;
    if (zoom === 1) {
      element.scrollTo(0, 0);
      return;
    }
    const bounds = img.getBoundingClientRect();
    element.scrollLeft += bounds.left + point.u * bounds.width - point.x;
    element.scrollTop += bounds.top + point.v * bounds.height - point.y;
  }, [zoom]);

  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const previous = drag.current;
    if (previous?.id !== event.pointerId) return;
    event.currentTarget.scrollLeft -= event.clientX - previous.x;
    event.currentTarget.scrollTop -= event.clientY - previous.y;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  }

  function finishDrag(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
  }

  return (
    <div
      ref={viewportRef}
      className="cebian-image-scrollport mx-4 mb-4 flex h-[72dvh] min-h-0 shrink overflow-auto overscroll-contain rounded select-none [overflow-anchor:none]"
      style={{ cursor: dragging ? 'grabbing' : canPan ? 'grab' : undefined }}
      onPointerDown={(event) => {
        const element = event.currentTarget;
        if (!canPan || event.button !== 0 || drag.current) return;
        const bounds = element.getBoundingClientRect();
        if (event.clientX - bounds.left >= element.clientWidth || event.clientY - bounds.top >= element.clientHeight) return;
        element.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
        setDragging(true);
      }}
      onPointerMove={moveDrag}
      onPointerUp={(event) => {
        moveDrag(event);
        finishDrag(event);
      }}
      onPointerCancel={finishDrag}
      onLostPointerCapture={finishDrag}
    >
      <img
        ref={imageRef}
        src={src}
        alt={alt}
        draggable={false}
        className="m-auto block flex-none max-w-none touch-none"
        onLoad={({ currentTarget }) => setImage({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight })}
        style={{ width: width || undefined, height: height || undefined }}
      />
    </div>
  );
}

export function ImagePreviewDialog({ src, alt, onEdit, downloadName, revokeSrcOnUnmount }: IImagePreviewDialogOptions) {
  const appearance = useChatAppearance();

  useEffect(() => {
    if (!revokeSrcOnUnmount) return;
    return () => {
      try {
        URL.revokeObjectURL(src);
      } catch {
        // revoke 对非 blob URL 是 no-op，对已 revoke 的 URL 抛错 —— 全部当无关错误忽略。
      }
    };
  }, [src, revokeSrcOnUnmount]);

  return (
    <>
      <div className="cebian-image-header" style={appearance ? chatAppearanceStyle(appearance) : undefined}>
        <DialogTitle className="cebian-image-title">{t('dialogs.imagePreview.title')}</DialogTitle>
        <div className="cebian-image-header-actions">
          {downloadName && (
            <button
              type="button"
              className="cebian-image-header-button"
              aria-label={t('common.download')}
              title={t('common.download')}
              onClick={() => {
                void saveDownload(src, downloadName)
                  .catch(() => toast.error(t('common.downloadFailed')));
              }}
            >
              <ImageDownloadIcon aria-hidden="true" />
            </button>
          )}
          <DialogClose asChild>
            <button type="button" className="cebian-image-header-button" aria-label={t('dialogs.imagePreview.close')}>
              <ImageCloseIcon aria-hidden="true" />
            </button>
          </DialogClose>
        </div>
      </div>
      <ImagePreviewViewport key={src} src={src} alt={alt || t('dialogs.imagePreview.alt')} />
      {onEdit && (
        <div className="flex shrink-0 justify-end px-4 pb-4">
          <Button onClick={() => { closeDialog(); onEdit(); }}>{t('dialogs.imagePreview.edit')}</Button>
        </div>
      )}
    </>
  );
}
