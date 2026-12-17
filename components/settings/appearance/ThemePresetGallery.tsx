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
      muted: '#6e6761',
      primary: '#bf4205',
      primaryFg: '#ffffff',
      success: '#0c7652',
      info: '#255ed1',
    },
    dark: {
      canvas: '#111010',
      sidebar: '#0c0b0b',
      card: '#191817',
      border: '#3b3632',
      ink: '#eeece9',
      muted: '#9c958e',
      primary: '#eb7b34',
      primaryFg: '#1a0b02',
      success: '#46c792',
      info: '#6fa5ec',
    },
  },
  apple: {
    light: {
      canvas: '#f5f5f7',
      sidebar: '#fbfbfd',
      card: '#ffffff',
      border: '#d2d2d7',
      ink: '#1d1d1f',
      muted: '#646469',
      primary: '#1d1d1f',
      primaryFg: '#ffffff',
      success: '#13754d',
      info: '#28599c',
    },
    dark: {
      canvas: '#0c0c0e',
      sidebar: '#09090b',
      card: '#161618',
      border: '#323236',
      ink: '#f5f5f7',
      muted: '#9a9aa0',
      primary: '#e6e6eb',
      primaryFg: '#0c0c0e',
      success: '#5dc696',
      info: '#7cb0e6',
    },
  },
  parchment: {
    light: {
      canvas: '#f4eee1',
      sidebar: '#ede5d4',
      card: '#fbf8f0',
      border: '#d8ccb7',
      ink: '#2f261d',
      muted: '#6d5f4f',
      primary: '#85512c',
      primaryFg: '#fdfaf4',
      success: '#2c6842',
      info: '#315b80',
    },
    dark: {
      canvas: '#17130f',
      sidebar: '#130f0c',
      card: '#211b16',
      border: '#3d332a',
      ink: '#e9dfd1',
      muted: '#a49584',
      primary: '#c99460',
      primaryFg: '#1b130c',
      success: '#83ba8d',
      info: '#8ab0cc',
    },
  },
  frosted: {
    light: {
      canvas: 'linear-gradient(135deg, #e1e5eb 0%, #eaeef2 52%, #e2e6ec 100%)',
      sidebar: 'rgba(230, 234, 240, 0.68)',
      card: 'rgba(244, 246, 249, 0.76)',
      border: 'rgba(98, 108, 124, 0.25)',
      ink: '#171c24',
      muted: '#4e5866',
      primary: '#33485f',
      primaryFg: '#f7f9fc',
      success: '#0f6a4b',
      info: '#2b4eb0',
      frosted: true,
    },
    dark: {
      canvas: 'linear-gradient(135deg, #101318 0%, #151a22 52%, #11151b 100%)',
      sidebar: 'rgba(16, 19, 26, 0.72)',
      card: 'rgba(31, 37, 46, 0.72)',
      border: 'rgba(255, 255, 255, 0.16)',
      ink: '#eef2f7',
      muted: '#a1adbc',
      primary: '#a1b8d1',
      primaryFg: '#0e141c',
      success: '#63cba0',
      info: '#829ff2',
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
      muted: '#56677a',
      primary: '#3a5773',
      primaryFg: '#ffffff',
      success: '#177056',
      info: '#2d50b2',
    },
    dark: {
      canvas: '#0e1319',
      sidebar: '#0a0e13',
      card: '#151c24',
      border: '#2b3849',
      ink: '#e4ebf2',
      muted: '#8c9eb0',
      primary: '#8daac7',
      primaryFg: '#0d141d',
      success: '#65c4a1',
      info: '#82a0f2',
    },
  },
  sage: {
    light: {
      canvas: '#f2f5f2',
      sidebar: '#e9efe9',
      card: '#fafcfa',
      border: '#cddad0',
      ink: '#1d2721',
      muted: '#58685d',
      primary: '#486653',
      primaryFg: '#ffffff',
      success: '#0f7056',
      info: '#2a5c8f',
    },
    dark: {
      canvas: '#0f1411',
      sidebar: '#0b0f0d',
      card: '#161d19',
      border: '#2c3a32',
      ink: '#e4ece6',
      muted: '#8e9f94',
      primary: '#96b59f',
      primaryFg: '#0d1611',
      success: '#54c9a2',
      info: '#78b0e2',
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
