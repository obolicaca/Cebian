import { useState } from 'react';
import { Camera } from 'lucide-react';
import { RegionCapture, ScrollingCapture, WindowCapture } from './ComposerCaptureIcons';
import { ComposerModeMenu, ComposerModeOption } from './ComposerModeMenu';
import { ComposerToolTooltip } from './ComposerToolTooltip';
import { Button } from '@/components/ui/button';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { t } from '@/lib/i18n';
import type { CaptureMode } from '@/lib/image-editor/protocol';

const CAPTURE_MODES = [
  { mode: 'region', label: 'chat.composer.screenshotRegion', icon: RegionCapture },
  { mode: 'viewport', label: 'chat.composer.screenshotViewport', icon: WindowCapture },
  { mode: 'fullPage', label: 'chat.composer.screenshotFullPage', icon: ScrollingCapture },
] as const;

function ScreenshotButton({ disabled, supportsImage, onCapture }: {
  disabled: boolean;
  supportsImage: boolean;
  onCapture: (mode: CaptureMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const label = t('chat.composer.screenshot');

  return (
    <Popover open={open && !disabled && supportsImage} onOpenChange={setOpen}>
      <ComposerToolTooltip label={supportsImage ? label : t('chat.composer.modelNoImage')}>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="icon-xs" aria-label={label} disabled={disabled || !supportsImage} className="size-7">
            <Camera className="size-3.5" />
          </Button>
        </PopoverTrigger>
      </ComposerToolTooltip>
      <ComposerModeMenu label={label}>
        {CAPTURE_MODES.map(({ mode, label, icon: Icon }) => (
          <ComposerModeOption
            key={mode}
            icon={<Icon className="size-4" strokeWidth={1.85} aria-hidden="true" />}
            label={t(label)}
            onClick={() => {
              setOpen(false);
              onCapture(mode);
            }}
          />
        ))}
      </ComposerModeMenu>
    </Popover>
  );
}

export { ScreenshotButton };
