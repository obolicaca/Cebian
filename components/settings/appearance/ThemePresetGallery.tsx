import { Check } from 'lucide-react';
import { RadioGroup as RadioGroupPrimitive } from 'radix-ui';
import { THEME_PRESETS, type ThemePreset } from '@/lib/persistence/storage';
import type { ResolvedTheme } from '@/lib/ui/theme';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';

interface PresetPreviewPalette {
  canvas: string;
  sidebar: string;
  card: string;
  border: string;
  ink: string;
  muted: string;
  primary: string;
  primaryFg: string;
  success: string;
  info: string;
  frosted?: boolean;
}

const PRESET_SWATCHES: Record<ThemePreset, Record<ResolvedTheme, PresetPreviewPalette>> = {
  classic: {
    light: {
      canvas: '#fafaf9',
      sidebar: '#f5f5f4',
      card: '#ffffff',
      border: '#d6d3d1',
      ink: '#1c1917',
      muted: '#a8a29e',
      primary: '#ea580c',
      primaryFg: '#ffffff',
      success: '#059669',
      info: '#2563eb',
    },
    dark: {
      canvas: '#0b0d10',
      sidebar: '#08090c',
      card: '#14171c',
      border: '#363c4a',
      ink: '#e8e8ec',
      muted: '#6e7685',
      primary: '#f97316',
      primaryFg: '#1a0a00',
      success: '#34d399',
      info: '#60a5fa',
    },
  },
  apple: {
    light: {
      canvas: '#f5f5f7',
      sidebar: '#fbfbfd',
      card: '#ffffff',
      border: '#d2d2d7',
      ink: '#1d1d1f',
      muted: '#9e9ea6',
      primary: '#1d1d1f',
      primaryFg: '#ffffff',
      success: '#167950',
      info: '#2b599c',
    },
    dark: {
      canvas: '#0c0c0e',
      sidebar: '#09090b',
      card: '#161618',
      border: '#323236',
      ink: '#f5f5f7',
      muted: '#7a7a80',
      primary: '#f5f5f7',
      primaryFg: '#0c0c0e',
      success: '#5ec796',
      info: '#7eb0e8',
    },
  },
  parchment: {
    light: {
      canvas: '#f4eee1',
      sidebar: '#ede5d4',
      card: '#fbf8f0',
      border: '#d8ccb7',
      ink: '#2f261d',
      muted: '#9b8d7a',
      primary: '#8a5630',
      primaryFg: '#fdfaf4',
      success: '#2d6f4b',
      info: '#336194',
    },
    dark: {
      canvas: '#17130f',
      sidebar: '#130f0c',
      card: '#211b16',
      border: '#3d332a',
      ink: '#e9dfd1',
      muted: '#867869',
      primary: '#c99460',
      primaryFg: '#1b130c',
      success: '#82be98',
      info: '#8eb5d8',
    },
  },
  frosted: {
    light: {
      canvas: 'linear-gradient(135deg, #d7e3f4 0%, #e9eef8 52%, #dce5f3 100%)',
      sidebar: 'rgba(255, 255, 255, 0.54)',
      card: 'rgba(255, 255, 255, 0.78)',
      border: 'rgba(100, 118, 144, 0.34)',
      ink: '#121824',
      muted: '#6b778a',
      primary: '#2b4a6e',
      primaryFg: '#ffffff',
      success: '#0b754f',
      info: '#1e52b5',
      frosted: true,
    },
    dark: {
      canvas: 'linear-gradient(135deg, #0b111e 0%, #18263d 52%, #0e1624 100%)',
      sidebar: 'rgba(16, 22, 34, 0.62)',
      card: 'rgba(32, 42, 58, 0.72)',
      border: 'rgba(255, 255, 255, 0.20)',
      ink: '#f0f4f9',
      muted: '#8f9eb3',
      primary: '#a2c0e3',
      primaryFg: '#0c1420',
      success: '#72dba9',
      info: '#8ec0f8',
      frosted: true,
    },
  },
  slate: {
    light: {
      canvas: '#f2f5f8',
      sidebar: '#e9eff5',
      card: '#fbfdff',
      border: '#cdd9e5',
      ink: '#1b2633',
      muted: '#7c8ea1',
      primary: '#3b5875',
      primaryFg: '#ffffff',
      success: '#1b785e',
      info: '#2b5a96',
    },
    dark: {
      canvas: '#0e1319',
      sidebar: '#0a0e13',
      card: '#151c24',
      border: '#2b3849',
      ink: '#e4ebf2',
      muted: '#6f8194',
      primary: '#89a9c9',
      primaryFg: '#0d141d',
      success: '#6ec7a5',
      info: '#85b5e8',
    },
  },
  sage: {
    light: {
      canvas: '#f2f5f2',
      sidebar: '#e9efe9',
      card: '#fafcfa',
      border: '#cddad0',
      ink: '#1d2721',
      muted: '#7f9184',
      primary: '#416654',
      primaryFg: '#ffffff',
      success: '#2a7150',
      info: '#30608e',
    },
    dark: {
      canvas: '#0f1411',
      sidebar: '#0b0f0d',
      card: '#161d19',
      border: '#2c3a32',
      ink: '#e4ece6',
      muted: '#718378',
      primary: '#8cb59f',
      primaryFg: '#0d1611',
      success: '#76c49c',
      info: '#84b3de',
    },
  },
};

const PRESET_LABELS: Record<ThemePreset, () => string> = {
  classic: () => t('settings.appearance.preset.classic'),
  apple: () => t('settings.appearance.preset.apple'),
  parchment: () => t('settings.appearance.preset.parchment'),
  frosted: () => t('settings.appearance.preset.frosted'),
  slate: () => t('settings.appearance.preset.slate'),
  sage: () => t('settings.appearance.preset.sage'),
};

interface ThemePresetGalleryProps {
  value: ThemePreset;
  resolvedMode: ResolvedTheme;
  labelId: string;
  disabled?: boolean;
  onChange: (preset: ThemePreset) => void;
}

/** 6 套主题风格的可视化微缩窗格选择器，实时反映当前浅色 / 深色模式。 */
function ThemePresetGallery({
  value,
  resolvedMode,
  labelId,
  disabled,
  onChange,
}: ThemePresetGalleryProps) {
  return (
    <RadioGroupPrimitive.Root
      value={value}
      onValueChange={(next) => onChange(next as ThemePreset)}
      aria-labelledby={labelId}
      disabled={disabled}
      className="grid grid-cols-2 gap-2.5 @min-[26rem]:grid-cols-3 @min-[42rem]:grid-cols-6"
    >
      {THEME_PRESETS.map((preset) => {
        const swatch = PRESET_SWATCHES[preset][resolvedMode];
        const label = PRESET_LABELS[preset]();
        return (
          <RadioGroupPrimitive.Item
            key={preset}
            value={preset}
            className={cn(
              'group relative flex flex-col gap-1.5 rounded-[8px] border border-border bg-background/60 p-1.5 text-left transition-colors duration-100 outline-none',
              'hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-ring',
              'data-[state=checked]:border-primary data-[state=checked]:bg-card data-[state=checked]:ring-1 data-[state=checked]:ring-primary/35',
              'disabled:pointer-events-none disabled:opacity-50',
            )}
          >
            <span
              aria-hidden="true"
              className="relative flex h-[54px] w-full overflow-hidden rounded-[6px] border"
              style={{
                background: swatch.canvas,
                borderColor: swatch.border,
              }}
            >
              <span
                className="flex w-[24%] shrink-0 flex-col gap-1 border-r p-1.5"
                style={{
                  background: swatch.sidebar,
                  borderColor: swatch.border,
                }}
              >
                <span className="h-1 w-full rounded-full" style={{ background: swatch.primary }} />
                <span className="h-1 w-4/5 rounded-full opacity-55" style={{ background: swatch.muted }} />
                <span className="h-1 w-3/5 rounded-full opacity-40" style={{ background: swatch.muted }} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col justify-between p-1.5">
                <span className="flex justify-end">
                  <span
                    className="h-2.5 w-3/5 rounded-[3px] border"
                    style={{
                      background: swatch.card,
                      borderColor: swatch.border,
                    }}
                  />
                </span>
                <span className="flex items-center gap-1">
                  <span className="h-1.5 w-3 rounded-[2px]" style={{ background: swatch.success }} />
                  <span className="h-1.5 w-2.5 rounded-[2px]" style={{ background: swatch.info }} />
                  <span className="h-1 flex-1 rounded-full opacity-45" style={{ background: swatch.ink }} />
                </span>
                <span
                  className="flex h-3.5 items-center justify-between rounded-[4px] border px-1"
                  style={{
                    background: swatch.card,
                    borderColor: swatch.border,
                    boxShadow: swatch.frosted
                      ? resolvedMode === 'dark'
                        ? 'inset 0 1px 0 rgba(255,255,255,0.18)'
                        : 'inset 0 1px 0 rgba(255,255,255,0.88)'
                      : undefined,
                  }}
                >
                  <span className="h-1 w-2/5 rounded-full opacity-45" style={{ background: swatch.muted }} />
                  <span
                    className="flex size-2 items-center justify-center rounded-[2px]"
                    style={{ background: swatch.primary }}
                  >
                    <span className="size-0.5 rounded-full" style={{ background: swatch.primaryFg }} />
                  </span>
                </span>
              </span>
              <span
                className={cn(
                  'pointer-events-none absolute top-1 right-1 z-10 flex size-4 items-center justify-center rounded-full shadow-xs transition-transform',
                  'scale-75 opacity-0 group-data-[state=checked]:scale-100 group-data-[state=checked]:opacity-100',
                  'bg-primary text-primary-foreground',
                )}
              >
                <Check className="size-2.5 stroke-[3]" />
              </span>
            </span>
            <span className="truncate px-0.5 text-center text-[11.5px] font-medium text-muted-foreground group-data-[state=checked]:text-foreground">
              {label}
            </span>
          </RadioGroupPrimitive.Item>
        );
      })}
    </RadioGroupPrimitive.Root>
  );
}

export { ThemePresetGallery };
export type { ThemePresetGalleryProps };
