const MAX_IMAGE_EDGE = 16_384;
const MAX_IMAGE_PIXELS = 16_000_000;
const MAX_TILES = 80;
const SCROLL_PRECISION = 0.5;
export const FULL_PAGE_RESTORE_IDLE_MS = 5000;

type ScrollAction = { kind: 'begin' | 'measure' | 'keep-alive' | 'restore' } | { kind: 'scroll'; top: number };
class PageHeightChangedError extends Error {}

/** Runs in the extension's isolated world of the capture document. */
async function scrollForScreenshot(action: ScrollAction, captureId: string, restoreAfterIdleMs: number) {
  const restoreEvent = 'cebian:restore-screenshot-scroll';
  type StyleChange = { style: CSSStyleDeclaration; property: string; value: string; priority: string };
  const scope = globalThis as typeof globalThis & {
    __cebianScreenshotScroll?: {
      id: string;
      changes: StyleChange[];
      fixed: HTMLElement[];
      restore: () => void;
      restoreTimer?: number;
    };
  };
  function setStyle(changes: StyleChange[], element: HTMLElement, property: string, value: string) {
    const style = element.style;
    changes.push({ style, property, value: style.getPropertyValue(property), priority: style.getPropertyPriority(property) });
    style.setProperty(property, value, 'important');
  }
  function sticksToPage(element: HTMLElement) {
    for (let parent = element.parentElement; parent && parent !== document.scrollingElement; parent = parent.parentElement) {
      if (/(auto|scroll|hidden|overlay)/.test(getComputedStyle(parent).overflowY)) return false;
    }
    return true;
  }

  if (action.kind === 'begin') {
    // An immediate retry after a reload can run in a different isolated world.
    document.dispatchEvent(new Event(restoreEvent));
    const changes: StyleChange[] = [];
    const fixed: HTMLElement[] = [];
    const left = window.scrollX;
    const top = window.scrollY;
    const session: NonNullable<typeof scope.__cebianScreenshotScroll> = { id: captureId, changes, fixed, restore };
    function restore() {
      window.clearTimeout(session.restoreTimer);
      document.removeEventListener(restoreEvent, restore);
      try {
        window.scrollTo({ left, top, behavior: 'instant' });
      } finally {
        for (const { style, property, value, priority } of changes.reverse()) {
          if (value) style.setProperty(property, value, priority);
          else style.removeProperty(property);
        }
        delete scope.__cebianScreenshotScroll;
      }
    }
    scope.__cebianScreenshotScroll = session;
    document.addEventListener(restoreEvent, restore);
    const root = document.scrollingElement;
    if (root instanceof HTMLElement) setStyle(changes, root, 'scroll-snap-type', 'none');
    for (const element of document.querySelectorAll('body *')) {
      if (!(element instanceof HTMLElement)) continue;
      const position = getComputedStyle(element).position;
      if (position === 'fixed') fixed.push(element);
      if (position === 'sticky' && sticksToPage(element)) {
        setStyle(changes, element, 'position', 'relative');
        for (const edge of ['top', 'right', 'bottom', 'left']) setStyle(changes, element, edge, 'auto');
      }
    }
  }

  const session = scope.__cebianScreenshotScroll;
  if (session?.id !== captureId) return;
  if (action.kind === 'restore') {
    session.restore();
    return;
  }
  // An extension reload can stop the worker before it reaches its cleanup block.
  window.clearTimeout(session.restoreTimer);
  session.restoreTimer = window.setTimeout(session.restore, restoreAfterIdleMs);
  if (action.kind === 'keep-alive') return;
  if (action.kind !== 'measure') {
    const top = action.kind === 'scroll' ? action.top : 0;
    if (top > 0) {
      for (const element of session.fixed) setStyle(session.changes, element, 'opacity', '0');
      session.fixed = [];
    }
    window.scrollTo({ left: 0, top, behavior: 'instant' });
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(resolve, 150);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        clearTimeout(timeout);
        resolve();
      }));
    });
  }
  const height = window.visualViewport?.scale === 1 ? window.visualViewport.height : window.innerHeight;
  return {
    x: window.scrollX,
    y: window.scrollY,
    width: window.innerWidth,
    height,
    frameHeight: Math.max(height, window.innerHeight),
    contentWidth: document.documentElement.clientWidth,
    contentHeight: Math.max(document.scrollingElement?.scrollHeight ?? 0, height),
  };
}

function readPng(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not encode the screenshot'));
    reader.readAsDataURL(blob);
  });
}

async function capturePageTiles(
  target: chrome.scripting.InjectionTarget,
  assertCurrent: () => Promise<void>,
  captureViewport: () => Promise<string>,
  signal: AbortSignal,
) {
  const captureId = crypto.randomUUID();
  async function scroll(action: ScrollAction) {
    const [frame] = await chrome.scripting.executeScript({
      target,
      func: scrollForScreenshot,
      args: [action, captureId, FULL_PAGE_RESTORE_IDLE_MS],
    });
    return frame?.result;
  }

  // Keep the document alive during slow browser captures or image encoding.
  const heartbeat = setInterval(() => {
    void scroll({ kind: 'keep-alive' }).catch(() => {});
  }, 1500);
  const stopHeartbeat = () => clearInterval(heartbeat);
  signal.addEventListener('abort', stopHeartbeat, { once: true });
  try {
    await assertCurrent();
    const first = await scroll({ kind: 'begin' });
    if (!first || first.x !== 0 || first.y !== 0 || first.contentWidth < 1 || first.height < 1) {
      throw new Error('Could not scroll to the top of the webpage');
    }
    if (first.contentHeight > first.height * MAX_TILES) throw new Error('The webpage is too long to capture');

    let viewport = first;
    let canvas: OffscreenCanvas | undefined;
    let output: OffscreenCanvasRenderingContext2D | null = null;
    let covered = 0;
    let tiles = 0;
    while (covered < first.contentHeight) {
      await assertCurrent();
      if (++tiles > MAX_TILES) throw new Error('The webpage is too long to capture');
      if (Math.abs(viewport.contentHeight - first.contentHeight) > SCROLL_PRECISION) {
        throw new PageHeightChangedError('The webpage height changed during capture');
      }
      if (viewport.width !== first.width || viewport.height !== first.height ||
          viewport.contentWidth !== first.contentWidth || viewport.x !== first.x || viewport.y > covered + 1 ||
          viewport.y + viewport.height <= covered) {
        throw new Error('The webpage shifted during capture');
      }

      const source = await captureViewport();
      await assertCurrent();
      const measured = await scroll({ kind: 'measure' });
      if (!measured || measured.x !== viewport.x || measured.y !== viewport.y ||
          measured.width !== viewport.width || measured.height !== viewport.height ||
          measured.contentWidth !== viewport.contentWidth) {
        throw new Error('The webpage moved during capture');
      }
      if (Math.abs(measured.contentHeight - first.contentHeight) > SCROLL_PRECISION) {
        throw new PageHeightChangedError('The webpage height changed during capture');
      }
      const image = await createImageBitmap(await (await fetch(source)).blob());
      try {
        const density = image.height / viewport.frameHeight;
        if (!canvas) {
          const scale = Math.min(density, MAX_IMAGE_EDGE / Math.max(first.contentWidth, first.contentHeight),
            Math.sqrt(MAX_IMAGE_PIXELS / (first.contentWidth * first.contentHeight)));
          canvas = new OffscreenCanvas(
            Math.max(1, Math.floor(first.contentWidth * scale)),
            Math.max(1, Math.floor(first.contentHeight * scale)),
          );
          output = canvas.getContext('2d');
          if (!output) throw new Error('Could not allocate the long screenshot');
        }

        const visibleBottom = viewport.y + viewport.height;
        const end = first.contentHeight - visibleBottom <= SCROLL_PRECISION ? first.contentHeight : visibleBottom;
        const sourceTop = Math.max(0, covered - viewport.y) * density;
        const sourceBottom = Math.min(end - viewport.y, viewport.height) * density;
        const outputTop = Math.round(covered * canvas.height / first.contentHeight);
        const outputBottom = Math.round(end * canvas.height / first.contentHeight);
        if (outputBottom > outputTop) {
          output?.drawImage(image, 0, sourceTop, image.width * first.contentWidth / viewport.width, sourceBottom - sourceTop,
            0, outputTop, canvas.width, outputBottom - outputTop);
        }
        covered = end;
      } finally {
        image.close();
      }

      if (covered < first.contentHeight) {
        await assertCurrent();
        const top = first.contentHeight - covered <= first.height ? first.contentHeight : covered - 1;
        const next = await scroll({ kind: 'scroll', top });
        if (!next) throw new Error('The webpage closed during capture');
        viewport = next;
      }
    }
    await assertCurrent();
    if (!canvas) throw new Error('Could not capture the webpage');
    return await readPng(await canvas.convertToBlob({ type: 'image/png' }));
  } finally {
    stopHeartbeat();
    signal.removeEventListener('abort', stopHeartbeat);
    // Only the original document can be restored, even if its tab has since navigated.
    try {
      await scroll({ kind: 'restore' });
    } catch {
      // The document can disappear while the screenshot is being canceled.
    }
  }
}

async function captureFullPage(
  target: chrome.scripting.InjectionTarget,
  assertCurrent: () => Promise<void>,
  captureViewport: () => Promise<string>,
  signal: AbortSignal,
) {
  try {
    return await capturePageTiles(target, assertCurrent, captureViewport, signal);
  } catch (error) {
    if (!(error instanceof PageHeightChangedError)) throw error;
    // Lazy-loaded content can change the page length when it first comes into view.
    signal.throwIfAborted();
    return await capturePageTiles(target, assertCurrent, captureViewport, signal);
  }
}

export { captureFullPage };
