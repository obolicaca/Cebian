import { useStorageItem } from './useStorageItem';
import { DEFAULT_THEME_PRESET, resolveThemePreset, themePresetPreference, type ThemePreset } from '@/lib/persistence/storage';

/** 实时读取当前生效的主题配色预设（经校验兜底为合法预设）。 */
function useThemePreset(): ThemePreset {
  const [raw] = useStorageItem(themePresetPreference, DEFAULT_THEME_PRESET);
  return resolveThemePreset(raw);
}

export { useThemePreset };
