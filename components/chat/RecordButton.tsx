import { useEffect, useRef, useState } from 'react';
import { CircleDot } from 'lucide-react';
import { toast } from 'sonner';
import { browser } from 'wxt/browser';
import { Button } from '@/components/ui/button';
import { CombinedRecording, NetworkRecording, PageRecording } from './ComposerCaptureIcons';
import { ComposerModeHint, ComposerModeMenu, ComposerModeOption, useComposerModeHintAbove } from './ComposerModeMenu';
import { ComposerToolTooltip } from './ComposerToolTooltip';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { useRecorder } from '@/hooks/useRecorder';
import { t } from '@/lib/i18n';
import type { RecorderOptions } from '@/lib/recorder/types';

export interface RecordButtonProps {
  /** Disable the start button (e.g. while the agent is running). Has no
   *  effect on the stop affordance — losing the recording because of an
   *  unrelated agent run would be worse than letting the user free up the
   *  tab observer. */
  disabled?: boolean;
  composer?: symbol;
}

/**
 * 已提示过的网络状态（`startedAt:state`）。放在模块级：输入框重新挂载（如切到设置页再回来）
 * 时不重复提示同一轮的同一状态。
 */
const toastedNetworkStates = new Set<string>();

const RECORDING_SCOPES = [
  { label: 'chat.recorder.interactions', hint: 'chat.recorder.interactionsHint', icon: PageRecording, options: { interactions: true, network: false } },
  { label: 'chat.recorder.network', hint: 'chat.recorder.networkScopeHint', icon: NetworkRecording, options: { interactions: false, network: true } },
  { label: 'chat.recorder.both', hint: 'chat.recorder.bothHint', icon: CombinedRecording, options: { interactions: true, network: true } },
] as const;

/** 封装录制通知（自动截断 / 网络异常）与 Firefox webRequest 可选权限申请。 */
function useRecorderController(composer?: symbol) {
  const recorder = useRecorder(composer);
  const { isOwner, truncated, startedAt, networkState, start } = recorder;
  const [starting, setStarting] = useState(false);

  // Toast on auto-stop. Latch on (startedAt, truncated) tuple so each
  // recording session that ends with a truncation reason fires exactly
  // once, regardless of broadcast ordering or whether the BG sends a
  // clean intermediate status.
  const lastToastedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!truncated || startedAt == null) return;
    // Only the owning instance's sidepanel toasts auto-stop.
    if (!isOwner) return;
    const key = `${startedAt}:${truncated}`;
    if (lastToastedRef.current === key) return;
    lastToastedRef.current = key;
    const i18nKey = truncated === 'event_limit'
      ? 'chat.recorder.autoStoppedEvents'
      : 'chat.recorder.autoStoppedTime';
    toast.info(t(i18nKey));
  }, [truncated, startedAt, isOwner]);

  // 网络录制中止 / 录不了：每轮每种状态提示一次
  useEffect(() => {
    if (!isOwner || startedAt == null) return;
    if (networkState !== 'aborted' && networkState !== 'unavailable') return;
    const key = `${startedAt}:${networkState}`;
    if (toastedNetworkStates.has(key)) return;
    toastedNetworkStates.add(key);
    if (networkState === 'aborted') {
      toast.warning(t(import.meta.env.FIREFOX ? 'chat.recorder.networkAbortedFirefox' : 'chat.recorder.networkAborted'));
    } else {
      toast.warning(t(import.meta.env.FIREFOX ? 'errors.recorder.networkUnavailableFirefox' : 'errors.recorder.networkUnavailable'));
    }
  }, [networkState, startedAt, isOwner]);

  function startWithPermission(options: RecorderOptions) {
    if (starting || isOwner) return;
    if (!import.meta.env.FIREFOX || !options.network) {
      start(options);
      return;
    }

    // Request optional permission in the recording option's click gesture.
    setStarting(true);
    void browser.permissions.request({ permissions: ['webRequest'] })
      .catch((error: unknown) => {
        console.warn('[recorder] webRequest permission request failed:', error);
        return false;
      })
      .then((granted) => {
        if (granted) {
          start(options);
        } else if (options.interactions) {
          toast.warning(t('errors.recorder.networkPermissionDenied'));
          start({ ...options, network: false });
        } else {
          toast.warning(t('errors.recorder.networkPermissionDeniedNotStarted'));
        }
      })
      .finally(() => setStarting(false));
  }

  return { ...recorder, starting, startWithPermission };
}

function RecordButton({ disabled, composer }: RecordButtonProps) {
  const { isOwner, starting, startWithPermission, stop } = useRecorderController(composer);
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState<{ label: (typeof RECORDING_SCOPES)[number]['label']; offset: number } | null>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const menuOpen = open && !disabled && !starting && !isOwner;

  useEffect(() => {
    if (disabled || isOwner) {
      window.clearTimeout(hoverTimer.current);
      setOpen(false);
      setHovered(null);
    }
  }, [disabled, isOwner]);
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);

  function clearHover() {
    window.clearTimeout(hoverTimer.current);
    setHovered(null);
  }

  function closeMenu() {
    clearHover();
    setOpen(false);
  }

  function startRecording(options: RecorderOptions) {
    if (!menuOpen) return;
    closeMenu();
    startWithPermission(options);
  }

  const label = t(isOwner ? 'chat.recorder.stop' : 'chat.recorder.record');
  const hintAbove = useComposerModeHintAbove();
  return (
    <Popover open={menuOpen} onOpenChange={(next) => {
      if (next) setOpen(true);
      else closeMenu();
    }}>
      <ComposerToolTooltip label={label}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            disabled={!isOwner && (disabled || starting)}
            onClick={(event) => {
              if (!isOwner) return;
              event.preventDefault();
              void stop();
            }}
            className={isOwner ? 'size-7 text-destructive hover:text-destructive/85 hover:bg-destructive/12' : 'size-7'}
          >
            <CircleDot className={isOwner ? 'size-3.5 animate-pulse' : 'size-3.5'} />
          </Button>
        </PopoverTrigger>
      </ComposerToolTooltip>
      <ComposerModeMenu label={t('chat.recorder.options')}>
        <div className="relative">
          {RECORDING_SCOPES.map(({ label, hint, icon: Icon, options }) => (
            <Tooltip key={label} open={hovered?.label === label} disableHoverableContent>
              <TooltipTrigger asChild>
                <ComposerModeOption
                  icon={<Icon className="size-4" strokeWidth={1.85} aria-hidden="true" />}
                  label={t(label)}
                  disabled={!menuOpen}
                  onPointerEnter={(event) => {
                    if (event.pointerType !== 'mouse' || event.buttons !== 0) return;
                    clearHover();
                    const offset = event.currentTarget.offsetTop;
                    hoverTimer.current = window.setTimeout(() => setHovered({ label, offset }), 200);
                  }}
                  onPointerLeave={clearHover}
                  onPointerDown={clearHover}
                  onPointerCancel={clearHover}
                  onClick={() => startRecording(options)}
                />
              </TooltipTrigger>
              <ComposerModeHint
                above={hintAbove}
                offset={hovered?.offset ?? 0}
                onEscapeKeyDown={closeMenu}
              >
                <p>{t(hint)}</p>
                {options.network && (
                  <p>{t(import.meta.env.FIREFOX ? 'chat.recorder.networkHintFirefox' : 'chat.recorder.networkHint')}</p>
                )}
              </ComposerModeHint>
            </Tooltip>
          ))}
        </div>
      </ComposerModeMenu>
    </Popover>
  );
}

export { RecordButton };
