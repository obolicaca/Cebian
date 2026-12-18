import { consumeToolApproval } from './tool-approval';
import { Type } from 'typebox';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { TOOL_SCREENSHOT } from '@/lib/tools/names';
import { executeInTabWithArgs } from '@/lib/browser/tab-actions';
import { ensureOffscreen } from './offscreen';
import type { OffscreenRequest, OffscreenResponse } from '@/entrypoints/offscreen/main';

// 多栏并发调用 screenshot 时必须串行：captureVisibleTab 依赖目标窗口的活动标签页且受
// Chromium 约 2 次/秒的调用配额限制，同时切标签会互相覆盖激活态并抓错画面。
const TAB_RENDER_WAIT_MS = 300;
const CAPTURE_SPACING_MS = 550;
let captureQueue: Promise<void> = Promise.resolve();
let lastCaptureAt = -Infinity;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 串行化互斥区：等待前一轮切标签+截图+恢复结束后再进入，排队期间响应 signal 取消。 */
async function withCaptureMutex<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const prev = captureQueue;
  let release!: () => void;
  captureQueue = new Promise<void>((resolve) => { release = resolve; });
  let acquired = false;
  try {
    if (signal) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
        prev.then(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        });
      });
    } else {
      await prev;
    }
    acquired = true;
    signal?.throwIfAborted();
    return await fn();
  } finally {
    if (acquired) {
      release();
    } else {
      // 排队期间被取消：不能立刻释放队列，必须等前驱完成后再把令牌传给后继，避免并发进入临界区。
      void prev.finally(release);
    }
  }
}

const ScreenshotParameters = Type.Object({
  quality: Type.Optional(
    Type.Number({
      description: 'JPEG quality (1-100). Default: 80.',
      minimum: 1,
      maximum: 100,
    }),
  ),
  selector: Type.Optional(
    Type.String({
      description:
        'CSS selector — capture only this element\'s visible bounding rect. ' +
        'The element is scrolled into view before capture. Takes priority over clip.',
    }),
  ),
  clip: Type.Optional(
    Type.Object({
      x: Type.Number({ description: 'X offset from viewport left (px).' }),
      y: Type.Number({ description: 'Y offset from viewport top (px).' }),
      width: Type.Number({ description: 'Region width (px).' }),
      height: Type.Number({ description: 'Region height (px).' }),
    }, {
      description: 'Viewport region to capture (pixels). Ignored if selector is provided.',
    }),
  ),
  tabId: Type.Number({
    description:
      'Required. Tab ID to capture. Read it from the `tabId:` line under `[Active Tab]` (or the windows list) in the context block. ' +
      'If the tab is not visible, it will be temporarily activated for the screenshot. ' +
      'Never omit — the active tab may have changed since the last context snapshot.',
  }),
});

/** Get viewport size + DPR for the active tab (used both for coord metadata and clip scaling). */
async function getViewportInfo(): Promise<{ width: number; height: number; dpr: number }> {
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    dpr: window.devicePixelRatio ?? 1,
  };
}

/** Get the bounding rect for a selector in the page. Waits one frame after scrollIntoView. */
async function getElementRect(selector: string): Promise<{ x: number; y: number; width: number; height: number } | null> {
  const el = document.querySelector(selector) as HTMLElement | null;
  if (!el) return null;
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  await new Promise(r => requestAnimationFrame(r));
  const rect = el.getBoundingClientRect();
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

/** Crop an image via the offscreen document's Canvas API. */
async function cropViaOffscreen(
  base64: string,
  crop: { x: number; y: number; width: number; height: number; dpr: number },
): Promise<string> {
  await ensureOffscreen();
  const dpr = crop.dpr;
  const scaledCrop = {
    x: Math.round(crop.x * dpr),
    y: Math.round(crop.y * dpr),
    width: Math.round(crop.width * dpr),
    height: Math.round(crop.height * dpr),
  };
  const resp: OffscreenResponse = await chrome.runtime.sendMessage({
    type: 'crop-image',
    imageData: base64,
    crop: scaledCrop,
  } satisfies OffscreenRequest);
  if (resp.error) throw new Error(`Crop failed: ${resp.error}`);
  return resp.result!;
}

export const screenshotTool: AgentTool<typeof ScreenshotParameters> = {
  name: TOOL_SCREENSHOT,
  label: 'Screenshot',
  description:
    'Capture a browser tab as an image for VISUAL analysis. ' +
    'USE FOR questions about rendered pixels: canvas/WebGL (maps, charts, games), video frames, embedded PDFs, SVG-as-paths, font/layout/z-index/overflow rendering bugs, CAPTCHAs to relay to the user, or when the user explicitly asks to see the page. ' +
    'DO NOT USE to find clickable elements, to verify that an action succeeded, or to survey the page before acting — those are DOM questions, use `inspect` (+ `read_page` for text) instead. A screenshot cannot produce a selector; if you plan to act afterwards you will still need `inspect`. ' +
    'Modes: full visible area (default), a specific element (pass `selector` — scrolled into view and cropped), or a viewport sub-area (pass `clip`). Composable: use `inspect` first to locate the element, then pass its selector here for the visual payload. ' +
    'The response includes a text block with the viewport size, device pixel ratio, and image dimensions — READ IT before passing any pixel coordinate from this image to `interact`. Image pixels = CSS pixels × DPR; `interact` expects CSS pixels, so divide by DPR (and add the crop origin when present).',
  parameters: ScreenshotParameters,

  async execute(_toolCallId, params, signal): Promise<AgentToolResult<{}>> {
    signal?.throwIfAborted();
    await consumeToolApproval(_toolCallId, params);
    signal?.throwIfAborted();
    const quality = params.quality ?? 80;
    const tabId = params.tabId;

    // 切标签、读视口、抓可见帧、恢复原标签全程放进串行互斥区，避免并发分栏互抢活动标签。
    // 离屏裁剪不依赖活动标签态，留在互斥区外执行以减少阻塞。
    const { base64, viewport, crop } = await withCaptureMutex(async () => {
      const targetTab = await chrome.tabs.get(tabId);
      const targetWindowId = targetTab.windowId;
      signal?.throwIfAborted();

      let previousTabId: number | undefined;
      const [activeTab] = await chrome.tabs.query({ active: true, windowId: targetWindowId });
      const activeTabId = activeTab?.id;
      try {
        if (tabId !== activeTabId && !(activeTabId === undefined && targetTab.active)) {
          previousTabId = activeTabId;
          await chrome.tabs.update(tabId, { active: true });
          await sleepAbortable(TAB_RENDER_WAIT_MS, signal);
        }
        // Always fetch viewport info: it's returned to the agent as metadata so the
        // agent can translate screenshot pixels (= CSS × dpr) back to CSS-pixel
        // coordinates before passing them to `interact`. Also reused as the DPR
        // source for the `clip` path instead of a separate round-trip.
        const viewportInfo = await executeInTabWithArgs(tabId, getViewportInfo, []);
        signal?.throwIfAborted();

        let cropRegion: { x: number; y: number; width: number; height: number; dpr: number } | null = null;
        if (params.selector) {
          const rect = await executeInTabWithArgs(tabId, getElementRect, [params.selector]);
          if (!rect) {
            throw new Error(`Element not found: ${params.selector}`);
          }
          cropRegion = { ...rect, dpr: viewportInfo.dpr };
        } else if (params.clip) {
          cropRegion = { ...params.clip, dpr: viewportInfo.dpr };
        }

        if (cropRegion && (cropRegion.width <= 0 || cropRegion.height <= 0)) {
          const origin = params.selector ? `selector "${params.selector}"` : 'clip';
          throw new Error(`Crop region has zero or negative dimensions: ${cropRegion.width}×${cropRegion.height} (from ${origin}). Verify the element is visible and laid out, or check the clip values.`);
        }

        // 使用单调时钟并防守负差值，避免系统时钟回拨导致互斥队列长时间卡死。
        const elapsed = performance.now() - lastCaptureAt;
        const waitSpacing = elapsed >= 0 && elapsed < CAPTURE_SPACING_MS ? CAPTURE_SPACING_MS - elapsed : 0;
        if (waitSpacing > 0) await sleepAbortable(waitSpacing, signal);
        signal?.throwIfAborted();

        const dataUrl = await chrome.tabs.captureVisibleTab(targetWindowId, { format: 'jpeg', quality });
        lastCaptureAt = performance.now();
        return {
          base64: dataUrl.replace(/^data:image\/jpeg;base64,/, ''),
          viewport: viewportInfo,
          crop: cropRegion,
        };
      } finally {
        if (previousTabId != null) {
          try { await chrome.tabs.update(previousTabId, { active: true }); } catch { /* tab may have been closed */ }
        }
      }
    }, signal);

    signal?.throwIfAborted();
    let finalBase64 = base64;
    if (crop) {
      finalBase64 = await cropViaOffscreen(base64, crop);
    }

    const imgW = crop
      ? Math.round(crop.width * crop.dpr)
      : Math.round(viewport.width * viewport.dpr);
    const imgH = crop
      ? Math.round(crop.height * crop.dpr)
      : Math.round(viewport.height * viewport.dpr);
    const dprStr = Number(viewport.dpr.toFixed(4)).toString();
    const parts: string[] = [
      `Viewport: ${viewport.width}×${viewport.height} CSS px`,
      `DPR: ${dprStr}`,
      `Image: ${imgW}×${imgH} px`,
    ];
    if (viewport.dpr !== 1) {
      parts.push(`To target \`interact\` from image pixel (px, py): x = px/${dprStr}, y = py/${dprStr}`);
    } else {
      parts.push('Image pixels == CSS pixels (dpr=1), no conversion needed');
    }
    if (crop) {
      parts.push(`Crop origin: CSS viewport (${crop.x}, ${crop.y}) — add this offset to the converted coords`);
    }
    const meta = parts.join(' · ');

    return {
      content: [
        { type: 'text', text: meta },
        { type: 'image', data: finalBase64, mimeType: 'image/jpeg' },
      ],
      details: {},
    };
  },
};
