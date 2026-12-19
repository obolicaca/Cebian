import { useState } from 'react';
import { Camera } from 'lucide-react';
import { RegionCapture, ScrollingCapture, WindowCapture } from './ComposerCaptureIcons';
import { ComposerModeHint, ComposerModeMenu, ComposerModeOption, useComposerModeHintAbove } from './ComposerModeMenu';
import { ComposerToolTooltip } from './ComposerToolTooltip';
import { Button } from '@/components/ui/button';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { t } from '@/lib/i18n';
import type { CaptureMode } from '@/lib/image-editor/protocol';
import { screenshotModeUnavailable } from '@/lib/image-editor/capture-target';

const CAPTURE_MODES = [
  { mode: 'region', label: 'chat.composer.screenshotRegion', icon: RegionCapture },
  { mode: 'viewport', label: 'chat.composer.screenshotViewport', icon: WindowCapture },
  { mode: 'fullPage', label: 'chat.composer.screenshotFullPage', icon: ScrollingCapture },
] as const;

function ScreenshotButton({ disabled, supportsImage, vfsTarget, onCapture }: {
  disabled: boolean;
  supportsImage: boolean;
  vfsTarget?: boolean;
  onCapture: (mode: CaptureMode) => void;
}) {
  const [open, setOpen] = useState(false);
  const hintAbove = useComposerModeHintAbove();
  const [hintOffset, setHintOffset] = useState(0);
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
        {CAPTURE_MODES.map(({ mode, label, icon: Icon }) => {
          const unavailable = screenshotModeUnavailable(mode, vfsTarget === true);
          const option = (
            <ComposerModeOption
              key={mode}
              icon={<Icon className="size-4" strokeWidth={1.85} aria-hidden="true" />}
              label={t(label)}
              disabled={unavailable !== undefined}
              onPointerEnter={event => setHintOffset(event.currentTarget.offsetTop)}
              onFocus={event => setHintOffset(event.currentTarget.offsetTop)}
              onClick={() => {
                setOpen(false);
                onCapture(mode);
              }}
            />
          );
          if (unavailable === undefined) return option;
          return (
            <Tooltip key={mode} disableHoverableContent>
              <TooltipTrigger asChild>
                <span tabIndex={0} className="block">{option}</span>
              </TooltipTrigger>
              <ComposerModeHint above={hintAbove} offset={hintOffset} onEscapeKeyDown={() => setOpen(false)}>
                {t(unavailable)}
              </ComposerModeHint>
            </Tooltip>
          );
        })}
      </ComposerModeMenu>
    </Popover>
  );
}

export { ScreenshotButton };
