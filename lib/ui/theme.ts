import { browser } from 'wxt/browser';
import {
  DEFAULT_THEME_PRESET,
  resolveThemePreset,
  themePreference,
  themePresetPreference,
  type ThemePreference,
  type ThemePreset,
} from '@/lib/persistence/storage';

type ResolvedTheme = 'dark' | 'light';

interface ThemeSnapshot {
  pref: ThemePreference;
  resolved: ResolvedTheme;
  preset: ThemePreset;
}

/** 校验并兜底明暗偏好，无效值统一回落 `system`。 */
function resolveThemePreference(value: unknown): ThemePreference {
  return value === 'dark' || value === 'light' || value === 'system' ? value : 'system';
}

/** 将 `system` 折算为当前系统浅色/深色（无 `matchMedia` 环境默认浅色）。 */
function resolveThemeMode(pref: ThemePreference, prefersDark?: boolean): ResolvedTheme {
  if (pref !== 'system') return pref;
  if (prefersDark !== undefined) return prefersDark ? 'dark' : 'light';
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light';
}

/** 向目标节点（默认文档根元素）写入 `data-theme` 与 `data-theme-preset` 属性。 */
function applyDocumentTheme(
  resolved: ResolvedTheme,
  preset: ThemePreset,
  target: Element | null = typeof document !== 'undefined' ? document.documentElement : null,
): void {
  if (!target) return;
  target.setAttribute('data-theme', resolved);
  target.setAttribute('data-theme-preset', resolveThemePreset(preset));
}

/**
 * 订阅明暗模式、主题预设及系统 `prefers-color-scheme` 变化，供 Shadow DOM 与无 React 入口使用。
 * 返回清理函数，安全处理扩展重载后 context 失效的情况。
 */
function watchDocumentTheme(onChange: (snapshot: ThemeSnapshot) => void): () => void {
  let active = true;
  let hydrated = false;
  let pref: ThemePreference = 'system';
  let preset: ThemePreset = DEFAULT_THEME_PRESET;
  let watchedPref = false;
  let watchedPreset = false;

  const emit = () => {
    if (!active || !hydrated) return;
    onChange({ pref, resolved: resolveThemeMode(pref), preset });
  };

  const mq = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
  const onMediaChange = () => {
    if (pref === 'system') emit();
  };
  mq?.addEventListener('change', onMediaChange);

  if (!browser.runtime?.id) {
    hydrated = true;
    emit();
    return () => {
      active = false;
      mq?.removeEventListener('change', onMediaChange);
    };
  }

  const safeCleanup = (unwatch?: () => void) => {
    if (!unwatch) return;
    try {
      if (browser.runtime?.id) unwatch();
    } catch {
      // 扩展重载时存储监听可能已随上下文失效。
    }
  };

  let unwatchPref: (() => void) | undefined;
  let unwatchPreset: (() => void) | undefined;
  try {
    unwatchPref = themePreference.watch((next) => {
      watchedPref = true;
      pref = resolveThemePreference(next);
      if (watchedPref && watchedPreset) hydrated = true;
      emit();
    });
    unwatchPreset = themePresetPreference.watch((next) => {
      watchedPreset = true;
      preset = resolveThemePreset(next);
      if (watchedPref && watchedPreset) hydrated = true;
      emit();
    });
  } catch {
    safeCleanup(unwatchPref);
    safeCleanup(unwatchPreset);
    hydrated = true;
    emit();
    return () => {
      active = false;
      mq?.removeEventListener('change', onMediaChange);
    };
  }

  void Promise.all([
    themePreference.getValue().catch(() => 'system' as const),
    themePresetPreference.getValue().catch(() => DEFAULT_THEME_PRESET),
  ]).then(([initialPref, initialPreset]) => {
    if (!active) return;
    if (!watchedPref) pref = resolveThemePreference(initialPref);
    if (!watchedPreset) preset = resolveThemePreset(initialPreset);
    hydrated = true;
    emit();
  });

  return () => {
    active = false;
    mq?.removeEventListener('change', onMediaChange);
    safeCleanup(unwatchPref);
    safeCleanup(unwatchPreset);
  };
}

export {
  applyDocumentTheme,
  resolveThemeMode,
  resolveThemePreference,
  watchDocumentTheme,
};
export type { ResolvedTheme, ThemeSnapshot };
