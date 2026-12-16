import { useState, useEffect } from 'react';
import { useStorageItem } from './useStorageItem';
import { themePreference } from '@/lib/persistence/storage';
import { resolveThemeMode, resolveThemePreference } from '@/lib/ui/theme';

/**
 * Reactive hook that returns whether the current theme is dark.
 * Handles 'system' preference by listening to OS `prefers-color-scheme`.
 */
export function useIsDark(): boolean {
  const [rawTheme] = useStorageItem(themePreference, 'system');
  const theme = resolveThemePreference(rawTheme);
  const [matchesDark, setMatchesDark] = useState(
    () => window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ?? false,
  );

  useEffect(() => {
    if (theme !== 'system') return;
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq) return;
    setMatchesDark(mq.matches);
    const handler = (e: MediaQueryListEvent) => setMatchesDark(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, [theme]);

  return resolveThemeMode(theme, matchesDark) === 'dark';
}
