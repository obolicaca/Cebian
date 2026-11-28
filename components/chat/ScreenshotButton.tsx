import { useState } from 'react';
import { Camera, Scan, ScrollText, SquareDashed } from 'lucide-react';
import { ComposerModeMenu } from './ComposerModeMenu';
import { ComposerToolTooltip } from './ComposerToolTooltip';
import { Button } from '@/components/ui/button';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { t } from '@/lib/i18n';
import type { CaptureMode } from '@/lib/image-editor/protocol';

const captureModes = [
  { mode: 'region', label: 'chat.composer.screenshotRegion', icon: SquareDashed },
  { mode: 'viewport', label: 'chat.composer.screenshotViewport', icon: Scan },
  { mode: 'fullPage', label: 'chat.composer.screenshotFullPage', icon: ScrollText },
] as const;

export function ScreenshotButton({ disabled, supportsImage, onCapture }: {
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
        {captureModes.map(({ mode, label, icon: Icon }) => (
          <Button key={mode} variant="ghost" size="sm" className="flex w-full justify-start gap-2" onClick={() => {
            setOpen(false);
            onCapture(mode);
          }}>
            <Icon className="size-4" aria-hidden="true" />
            {t(label)}
          </Button>
        ))}
      </ComposerModeMenu>
    </Popover>
  );
}
