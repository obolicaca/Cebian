import { useState } from 'react';
import { Scissors, SlidersHorizontal, Sparkles, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { CompactionStrategy, ContextUsage } from '@/lib/ipc/protocol';
import { formatCompactCount } from '@/lib/utils';
import { t } from '@/lib/i18n';

interface CompactionPromptBarProps {
  usage: ContextUsage;
  busy?: boolean;
  onCompact: (options?: { strategy?: CompactionStrategy; focus?: string; explicit?: boolean }) => void;
  onDismiss: () => void;
}

/**
 * 达到 80%（或用户设定阈值）时浮现在输入框上方的轻量提醒卡片：
 * 主动询问用户是否压缩较早历史，支持「立即压缩（可选填保留重点）」「仅轻量瘦身」「暂不压缩」。
 */
export function CompactionPromptBar({
  usage,
  busy = false,
  onCompact,
  onDismiss,
}: CompactionPromptBarProps) {
  const [showFocus, setShowFocus] = useState(false);
  const [focus, setFocus] = useState('');

  const percent = Math.round((usage.tokens / usage.contextWindow) * 100);
  const hasPrunable = usage.reclaimableToolTokens > 0;

  const triggerFullCompact = () => {
    const trimmed = focus.trim();
    onCompact({
      strategy: 'full',
      ...(trimmed ? { focus: trimmed } : {}),
      explicit: true,
    });
    setFocus('');
    setShowFocus(false);
  };

  return (
    <div
      role="region"
      aria-label={t('chat.compactionPrompt.label')}
      className="mb-2 rounded-xl border border-amber-500/35 bg-amber-500/[0.07] px-3 py-2.5 text-xs text-foreground shadow-xs"
    >
      <div className="flex items-start gap-2">
        <Sparkles className="mt-0.5 size-3.5 shrink-0 text-amber-500" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-medium leading-snug">
            {t('chat.compactionPrompt.title', [
              String(percent),
              formatCompactCount(usage.tokens),
              formatCompactCount(usage.contextWindow),
            ])}
          </p>
          <p className="text-[0.72rem] text-muted-foreground leading-snug">
            {usage.hardLimitTokens !== null
              ? t('chat.compactionPrompt.hintWithHardLimit', [
                  String(Math.round((usage.hardLimitTokens / usage.contextWindow) * 100)),
                ])
              : t('chat.compactionPrompt.hint')}
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={onDismiss}
          disabled={busy}
          aria-label={t('chat.compactionPrompt.dismiss')}
          title={t('chat.compactionPrompt.dismiss')}
          className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5" />
        </Button>
      </div>

      {showFocus && (
        <div className="mt-2">
          <input
            type="text"
            value={focus}
            disabled={busy}
            onChange={(event) => setFocus(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                triggerFullCompact();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                setShowFocus(false);
              }
            }}
            placeholder={t('chat.compactionPrompt.focusPlaceholder')}
            aria-label={t('chat.compactionPrompt.focusLabel')}
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-primary focus:outline-none"
          />
        </div>
      )}

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          variant="default"
          size="xs"
          disabled={busy}
          onClick={triggerFullCompact}
          className="h-7 px-2.5 text-xs"
        >
          {t('chat.contextUsage.compactNow')}
        </Button>
        {hasPrunable && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => onCompact({ strategy: 'light', explicit: true })}
            className="h-7 gap-1 px-2.5 text-xs"
          >
            <Scissors className="size-3" aria-hidden="true" />
            {t('chat.compactionPrompt.pruneOnly', [formatCompactCount(usage.reclaimableToolTokens)])}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={busy}
          onClick={() => setShowFocus((prev) => !prev)}
          aria-expanded={showFocus}
          className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
        >
          <SlidersHorizontal className="size-3" aria-hidden="true" />
          {t('chat.compactionPrompt.addFocus')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={busy}
          onClick={onDismiss}
          className="ml-auto h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
        >
          {t('chat.compactionPrompt.later')}
        </Button>
      </div>
    </div>
  );
}
