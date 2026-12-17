import { describe, expect, it, vi } from 'vitest';
import { classifyFaviconPixels, detectFaviconTone, faviconToneClass, patchSvgSize } from '@/lib/ui/favicon-tone';

function makeGrid(fill: (index: number) => [number, number, number, number], count = 64): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(count * 4);
  for (let i = 0; i < count; i++) {
    const [r, g, b, a] = fill(i);
    buf[i * 4] = r;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = b;
    buf[i * 4 + 3] = a;
  }
  return buf;
}

describe('classifyFaviconPixels', () => {
  it('classifies pure-white transparent silhouettes (e.g. GitHub dark favicon) as light-mono', () => {
    const pixels = makeGrid((i) => (i % 2 === 0 ? [255, 255, 255, 255] : [0, 0, 0, 0]));
    expect(classifyFaviconPixels(pixels)).toBe('light-mono');
    expect(faviconToneClass('light-mono')).toBe('favicon-tone-light-mono');
  });

  it('classifies pure-black transparent silhouettes (e.g. GitHub/X light favicon) as dark-mono', () => {
    const pixels = makeGrid((i) => (i % 2 === 0 ? [18, 18, 20, 255] : [0, 0, 0, 0]));
    expect(classifyFaviconPixels(pixels)).toBe('dark-mono');
    expect(faviconToneClass('dark-mono')).toBe('favicon-tone-dark-mono');
  });

  it('keeps colorful brand icons untouched as normal', () => {
    // 彩色品牌图标（如 Vivaldi / YouTube 红色图标）保持原色
    const pixels = makeGrid((i) => (i % 2 === 0 ? [239, 57, 57, 255] : [0, 0, 0, 0]));
    expect(classifyFaviconPixels(pixels)).toBe('normal');
    expect(faviconToneClass('normal')).toBe('');
  });

  it('keeps icons with built-in dark/light contrast (white glyph on black plate or vice versa) as normal', () => {
    const whiteOnBlack = makeGrid((i) => (i < 48 ? [15, 15, 15, 255] : [250, 250, 250, 255]));
    const blackOnWhite = makeGrid((i) => (i < 48 ? [250, 250, 250, 255] : [15, 15, 15, 255]));
    expect(classifyFaviconPixels(whiteOnBlack)).toBe('normal');
    expect(classifyFaviconPixels(blackOnWhite)).toBe('normal');
  });

  it('returns normal for fully transparent pixels', () => {
    const empty = makeGrid(() => [0, 0, 0, 0]);
    expect(classifyFaviconPixels(empty)).toBe('normal');
  });
});

describe('patchSvgSize', () => {
  it('adds explicit width and height for viewBox-only SVGs even with stroke-width', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" stroke-width="2" viewBox="0 0 32 32"><path fill="#fff"/></svg>';
    expect(patchSvgSize(svg)).toContain('width="16" height="16"');
  });

  it('returns null when both width and height are already present', () => {
    const svg = '<svg width="32" height="32" viewBox="0 0 32 32"><circle r="10"/></svg>';
    expect(patchSvgSize(svg)).toBeNull();
  });
});

describe('detectFaviconTone', () => {
  it('skips fetch for non-fetchable browser internal schemes', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      expect(await detectFaviconTone('chrome://favicon/https://example.com')).toBe('normal');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
