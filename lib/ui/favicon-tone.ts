import { useEffect, useRef, useState } from 'react';

type FaviconTone = 'light-mono' | 'dark-mono' | 'normal';

const SAMPLE_SIZE = 16;
const CACHE_LIMIT = 200;
const FETCHABLE_SCHEME = /^(https?:|data:|blob:|chrome-extension:|moz-extension:)/i;
const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)';

const toneCache = new Map<string, Promise<FaviconTone>>();
const resolvedTone = new Map<string, FaviconTone>();

function osColorScheme(): 'dark' | 'light' {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light';
  return window.matchMedia(DARK_SCHEME_QUERY).matches ? 'dark' : 'light';
}

function cacheKey(src: string, scheme = osColorScheme()): string {
  return `${scheme}|${src}`;
}

function trimMap<K, V>(map: Map<K, V>): void {
  if (map.size < CACHE_LIMIT) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

/**
 * 为仅含 `viewBox`、缺少显式 `width`/`height` 的 SVG 补齐采样尺寸，
 * 避免 Firefox 上 `Image.naturalWidth === 0` 导致跳过像素检测。
 */
function patchSvgSize(svgText: string): string | null {
  const match = svgText.match(/<svg\b[^>]*>/i);
  if (!match) return null;
  const openTag = match[0];
  const hasWidth = /(?:^|\s)width\s*=/i.test(openTag);
  const hasHeight = /(?:^|\s)height\s*=/i.test(openTag);
  if (hasWidth && hasHeight) return null;
  const additions = `${hasWidth ? '' : ` width="${SAMPLE_SIZE}"`}${hasHeight ? '' : ` height="${SAMPLE_SIZE}"`}`;
  const patched = openTag.endsWith('/>')
    ? `${openTag.slice(0, -2)}${additions}/>`
    : `${openTag.slice(0, -1)}${additions}>`;
  return svgText.slice(0, match.index!) + patched + svgText.slice(match.index! + openTag.length);
}

/**
 * 纯函数：基于 RGBA 像素采样判断图标是否为「缺乏内部对比度的纯浅色/纯深色单色图标」。
 *
 * - 纯白透明轮廓（例如 macOS 深色模式下 GitHub 返回的 `favicon-dark.svg`）：
 *   低饱和度且绝大部分不透明像素极亮（无深色像素），在浅色主题底面上几乎隐形 -> `light-mono`。
 * - 纯黑透明轮廓（例如浅色模式下的 GitHub / X / Vercel 图标）：
 *   低饱和度且绝大部分不透明像素极暗（无浅色像素），在深色主题底面上几乎隐形 -> `dark-mono`。
 * - 彩色图标（如 Vivaldi、Google）或自带反差底板的双色徽章（如黑底白字/白底黑字）：
 *   自身已具备清晰对比度，无需反色 -> `normal`。
 */
function classifyFaviconPixels(rgba: Uint8ClampedArray): FaviconTone {
  let opaque = 0;
  let chromaSum = 0;
  let lightCount = 0;
  let darkCount = 0;

  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (a < 48) continue;
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    opaque++;
    chromaSum += Math.max(r, g, b) - Math.min(r, g, b);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (lum >= 185) lightCount++;
    else if (lum <= 95) darkCount++;
  }

  if (opaque === 0) return 'normal';
  const avgChroma = chromaSum / opaque;
  if (avgChroma >= 28) return 'normal';

  const lightRatio = lightCount / opaque;
  const darkRatio = darkCount / opaque;
  if (lightRatio >= 0.85 && darkRatio < 0.05) return 'light-mono';
  if (darkRatio >= 0.85 && lightRatio < 0.05) return 'dark-mono';
  return 'normal';
}

/** 将已解码的图片采样到 16×16 离屏画布；跨域污染画布或尺寸为 0 时返回 null。 */
function sampleImageElement(img: HTMLImageElement): FaviconTone | null {
  if (!img.complete || img.naturalWidth === 0 || img.naturalHeight === 0) return null;
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = SAMPLE_SIZE;
  canvas.height = SAMPLE_SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(img, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const { data } = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    return classifyFaviconPixels(data);
  } catch {
    return null;
  }
}

async function decodeAndSampleBlob(blob: Blob): Promise<FaviconTone | null> {
  let objectUrl: string | undefined;
  try {
    objectUrl = URL.createObjectURL(blob);
    const img = await new Promise<HTMLImageElement | null>((resolve) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => resolve(null);
      el.src = objectUrl!;
    });
    return img ? sampleImageElement(img) : null;
  } catch {
    return null;
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

/** 通过 Blob URL 加载图片以规避跨域 canvas 污染（同时兼容 SVG 与位图 favicon）。失败时返回 null，避免污染缓存。 */
async function sampleViaFetch(src: string): Promise<FaviconTone | null> {
  if (!FETCHABLE_SCHEME.test(src)) return null;
  if (typeof fetch === 'undefined' || typeof Image === 'undefined' || typeof URL === 'undefined') {
    return null;
  }
  try {
    const response = await fetch(src, { credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!response.ok) return null;
    const blob = await response.blob();
    const direct = await decodeAndSampleBlob(blob);
    if (direct !== null) return direct;
    // Firefox 对仅含 viewBox 的 SVG 会返回 naturalWidth === 0，补齐显式尺寸后再采样一次。
    if (blob.type.includes('svg') || /\.svg(?:[?#]|$)/i.test(src)) {
      const patched = patchSvgSize(await blob.text());
      if (patched) {
        return decodeAndSampleBlob(new Blob([patched], { type: 'image/svg+xml' }));
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 探测 favicon 色调并按「系统明暗 + URL」缓存结果（适配含 `prefers-color-scheme` 的动态 SVG）。
 * 优先直接读取同源 `<img>`（例如 `/_favicon/`）的像素；若跨域被污染则通过扩展权限 `fetch` 为 Blob URL 再采样。
 * 临时网络或解码失败不写入缓存，后续重新打开仍可自动恢复。
 */
function detectFaviconTone(src: string, img?: HTMLImageElement | null): Promise<FaviconTone> {
  const key = cacheKey(src);
  const cached = toneCache.get(key);
  if (cached) return cached;

  const direct = img ? sampleImageElement(img) : null;
  if (direct !== null) {
    trimMap(resolvedTone);
    resolvedTone.set(key, direct);
    const resolved = Promise.resolve(direct);
    trimMap(toneCache);
    toneCache.set(key, resolved);
    return resolved;
  }

  trimMap(toneCache);
  const task = sampleViaFetch(src).then((result) => {
    if (result === null) {
      if (toneCache.get(key) === task) toneCache.delete(key);
      return 'normal' as const;
    }
    trimMap(resolvedTone);
    resolvedTone.set(key, result);
    return result;
  });
  toneCache.set(key, task);
  return task;
}

/** 根据色调返回对应的主题自适配反色类名（由 CSS 按当前浅/深主题实时生效，切主题零延迟）。 */
function faviconToneClass(tone: FaviconTone): string {
  if (tone === 'light-mono') return 'favicon-tone-light-mono';
  if (tone === 'dark-mono') return 'favicon-tone-dark-mono';
  return '';
}

/** React Hook：跟踪指定 favicon URL 的单色极性，并监听系统明暗切换，供 `WebsiteLinkIcon` 与 `TabIdentity` 复用。 */
function useFaviconTone(src?: string): [FaviconTone, (img: HTMLImageElement) => void] {
  const [scheme, setScheme] = useState<'dark' | 'light'>(osColorScheme);
  const key = src ? cacheKey(src, scheme) : undefined;
  const [state, setState] = useState<{ key: string; tone: FaviconTone } | null>(null);
  const imgRef = useRef<{ src: string; img: HTMLImageElement } | null>(null);
  const latestKey = useRef(key);
  latestKey.current = key;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(DARK_SCHEME_QUERY);
    const onChange = () => setScheme(media.matches ? 'dark' : 'light');
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (!src || !key) return;
    if (resolvedTone.has(key)) return;
    let active = true;
    const cached = toneCache.get(key);
    const loadedImg = imgRef.current?.src === src ? imgRef.current.img : null;
    const task = cached ?? (loadedImg?.isConnected && loadedImg.complete
      ? detectFaviconTone(src, loadedImg)
      : undefined);
    if (!task) return;
    void task.then((result) => {
      if (active && latestKey.current === key) setState({ key, tone: result });
    });
    return () => {
      active = false;
    };
  }, [src, key]);

  const handleLoad = (img: HTMLImageElement) => {
    if (!src || !key) return;
    imgRef.current = { src, img };
    const requestedKey = key;
    void detectFaviconTone(src, img).then((result) => {
      if (latestKey.current === requestedKey) setState({ key: requestedKey, tone: result });
    });
  };

  const tone: FaviconTone = !key
    ? 'normal'
    : state?.key === key
      ? state.tone
      : (resolvedTone.get(key) ?? 'normal');

  return [tone, handleLoad];
}

// ─── 公开 API ───

export { classifyFaviconPixels, detectFaviconTone, faviconToneClass, patchSvgSize, useFaviconTone };
export type { FaviconTone };
