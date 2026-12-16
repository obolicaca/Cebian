import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_THEME_PRESET,
  themePreference,
  type ThemePreference,
} from '@/lib/persistence/storage';
import {
  applyDocumentTheme,
  resolveThemeMode,
  resolveThemePreference,
  watchDocumentTheme,
  type ResolvedTheme,
  type ThemeSnapshot,
} from '@/lib/ui/theme';

interface DocumentThemeState {
  theme: ThemePreference;
  setTheme: (next: ThemePreference) => void;
  resolved: ResolvedTheme;
  ready: boolean;
}

/**
 * 扩展独立页面（sidepanel / settings / vfs / user-permission）共用的主题同步 Hook。
 * 通过 `watchDocumentTheme` 先挂监听再并发读取明暗模式与主题预设，立即写入 `data-theme` 与
 * `data-theme-preset` 后放行首帧渲染，避免 FOUC 及初读与 watch 竞态。
 */
function useDocumentTheme(): DocumentThemeState {
  const [snapshot, setSnapshot] = useState<ThemeSnapshot | null>(null);

  useEffect(() => watchDocumentTheme((next) => {
    applyDocumentTheme(next.resolved, next.preset);
    setSnapshot(next);
  }), []);

  useEffect(() => {
    if (!snapshot) return;
    applyDocumentTheme(snapshot.resolved, snapshot.preset);
  }, [snapshot]);

  const setTheme = useCallback((next: ThemePreference) => {
    const valid = resolveThemePreference(next);
    const resolved = resolveThemeMode(valid);
    setSnapshot((prev) => ({
      pref: valid,
      resolved,
      preset: prev?.preset ?? DEFAULT_THEME_PRESET,
    }));
    void themePreference.setValue(valid).catch((err) => {
      console.error('[theme] failed to persist theme preference', err);
      void themePreference.getValue().then((stored) => {
        const persisted = resolveThemePreference(stored);
        setSnapshot((prev) => ({
          pref: persisted,
          resolved: resolveThemeMode(persisted),
          preset: prev?.preset ?? DEFAULT_THEME_PRESET,
        }));
      }).catch(() => {});
    });
  }, []);

  return {
    theme: snapshot?.pref ?? 'system',
    setTheme,
    resolved: snapshot?.resolved ?? resolveThemeMode('system'),
    ready: snapshot !== null,
  };
}

export { useDocumentTheme };
export type { DocumentThemeState };
