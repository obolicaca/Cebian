import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  DEFAULT_THEME_PRESET,
  THEME_PRESETS,
  resolveThemePreset,
  themePreference,
  themePresetPreference,
} from '@/lib/persistence/storage';
import {
  applyDocumentTheme,
  resolveThemeMode,
  resolveThemePreference,
  watchDocumentTheme,
  type ThemeSnapshot,
} from '@/lib/ui/theme';

function createMockMatchMedia(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const mq = {
    get matches() { return matches; },
    media: '(prefers-color-scheme: dark)',
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
      listeners.delete(listener);
    },
  };
  return {
    matchMedia: vi.fn(() => mq as unknown as MediaQueryList),
    setMatches(next: boolean) {
      matches = next;
      for (const listener of listeners) {
        listener({ matches: next } as MediaQueryListEvent);
      }
    },
    listenerCount: () => listeners.size,
  };
}

describe('resolveThemePreset', () => {
  it('保留全部 6 套合法内置主题预设', () => {
    expect(THEME_PRESETS).toEqual(['classic', 'apple', 'parchment', 'frosted', 'slate', 'sage']);
    for (const preset of THEME_PRESETS) {
      expect(resolveThemePreset(preset)).toBe(preset);
    }
  });

  it('无效或损坏的存储值统一安全回落到 classic', () => {
    expect(resolveThemePreset(undefined)).toBe(DEFAULT_THEME_PRESET);
    expect(resolveThemePreset(null)).toBe('classic');
    expect(resolveThemePreset('')).toBe('classic');
    expect(resolveThemePreset('neon-candy')).toBe('classic');
    expect(resolveThemePreset(123)).toBe('classic');
  });
});

describe('resolveThemePreference & resolveThemeMode', () => {
  it('校验明暗偏好并折算 system 模式', () => {
    expect(resolveThemePreference('dark')).toBe('dark');
    expect(resolveThemePreference('light')).toBe('light');
    expect(resolveThemePreference('system')).toBe('system');
    expect(resolveThemePreference('invalid')).toBe('system');

    expect(resolveThemeMode('light', true)).toBe('light');
    expect(resolveThemeMode('dark', false)).toBe('dark');
    expect(resolveThemeMode('system', true)).toBe('dark');
    expect(resolveThemeMode('system', false)).toBe('light');
  });
});

describe('applyDocumentTheme', () => {
  it('向目标元素同步写入 data-theme 与 data-theme-preset', () => {
    const attrs = new Map<string, string>();
    const fakeEl = {
      setAttribute: (k: string, v: string) => { attrs.set(k, v); },
    } as unknown as Element;

    applyDocumentTheme('dark', 'frosted', fakeEl);
    expect(attrs.get('data-theme')).toBe('dark');
    expect(attrs.get('data-theme-preset')).toBe('frosted');

    // 非法 preset 兜底为 classic
    applyDocumentTheme('light', 'unknown' as never, fakeEl);
    expect(attrs.get('data-theme')).toBe('light');
    expect(attrs.get('data-theme-preset')).toBe('classic');
  });
});

describe('watchDocumentTheme', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('首读完成后推送存储中的明暗与预设，并实时同步后续更新', async () => {
    const media = createMockMatchMedia(false);
    vi.stubGlobal('matchMedia', media.matchMedia);

    await themePreference.setValue('dark');
    await themePresetPreference.setValue('parchment');

    const received: ThemeSnapshot[] = [];
    const unwatch = watchDocumentTheme((snapshot) => received.push(snapshot));

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({ pref: 'dark', resolved: 'dark', preset: 'parchment' });

    await themePresetPreference.setValue('frosted');
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[1]).toEqual({ pref: 'dark', resolved: 'dark', preset: 'frosted' });

    unwatch();
    expect(media.listenerCount()).toBe(0);
  });

  it('仅在 system 模式下响应 prefers-color-scheme 变化', async () => {
    const media = createMockMatchMedia(false);
    vi.stubGlobal('matchMedia', media.matchMedia);

    await themePreference.setValue('system');
    await themePresetPreference.setValue('apple');

    const received: ThemeSnapshot[] = [];
    const unwatch = watchDocumentTheme((snapshot) => received.push(snapshot));

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({ pref: 'system', resolved: 'light', preset: 'apple' });

    media.setMatches(true);
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({ pref: 'system', resolved: 'dark', preset: 'apple' });

    await themePreference.setValue('light');
    await vi.waitFor(() => expect(received).toHaveLength(3));
    expect(received[2]).toEqual({ pref: 'light', resolved: 'light', preset: 'apple' });

    // 显式浅色模式下忽略系统深色切换
    media.setMatches(false);
    media.setMatches(true);
    expect(received).toHaveLength(3);

    unwatch();
  });

  it('初读完成前到达的 watch 推送不会被迟到的旧初读覆盖', async () => {
    const media = createMockMatchMedia(false);
    vi.stubGlobal('matchMedia', media.matchMedia);

    let resolveInitialPreset!: (value: 'classic') => void;
    const delayedPreset = new Promise<'classic'>((resolve) => { resolveInitialPreset = resolve; });
    vi.spyOn(themePresetPreference, 'getValue').mockReturnValueOnce(delayedPreset);

    const received: ThemeSnapshot[] = [];
    const unwatch = watchDocumentTheme((snapshot) => received.push(snapshot));

    await themePresetPreference.setValue('sage');
    resolveInitialPreset('classic');

    await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(1));
    expect(received.at(-1)).toEqual({ pref: 'system', resolved: 'light', preset: 'sage' });

    unwatch();
  });

  it('扩展上下文失效（缺少 runtime.id）时安全回落默认主题并正确清理', () => {
    const media = createMockMatchMedia(true);
    vi.stubGlobal('matchMedia', media.matchMedia);
    const runtimeSpy = vi.spyOn(fakeBrowser.runtime, 'id', 'get').mockReturnValue('' as unknown as string);

    const received: ThemeSnapshot[] = [];
    const unwatch = watchDocumentTheme((snapshot) => received.push(snapshot));

    expect(received).toEqual([{ pref: 'system', resolved: 'dark', preset: 'classic' }]);
    unwatch();
    expect(media.listenerCount()).toBe(0);
    runtimeSpy.mockRestore();
  });
});
