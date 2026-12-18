import { Activity, Files, GitFork, Quote, RotateCcw, type LucideIcon } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Popover as PopoverPrimitive } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { CopyButton } from '@/components/common/CopyButton';
import { SpeakButton } from '@/components/common/SpeakButton';
import { getDisplayLanguage, t } from '@/lib/i18n';

interface ReplyCompletion {
  timestamp: number;
  localDay: number;
}

export interface MessageMetaProps {
  modelLabel?: string;
  /** Uncached input tokens (pi-ai `usage.input`). */
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
  completion?: ReplyCompletion;
  /** Tokens served from prompt cache (pi-ai `usage.cacheRead`). */
  cacheReadTokens?: number;
  /** Tokens written to prompt cache (pi-ai `usage.cacheWrite`). */
  cacheWriteTokens?: number;
  /** When provided, a copy button is rendered on the left of the row,
   *  before any retry button. */
  text?: string;
  getPlainText?: () => string;
  /** When provided (alongside `text`), a read-aloud button is rendered after
   *  the retry / fork buttons. Lazily yields the message's plain text. */
  getSpeakText?: () => string;
  /** When provided, a retry button is rendered next to the copy button.
   *  The caller decides eligibility (last turn-closing assistant, agent idle, etc.). */
  onRetry?: () => void;
  onQuote?: () => void;
  /** 提供时在重试之后渲染「分叉」按钮（issue #60）：从这条回复处另开一条独立会话。 */
  onFork?: () => void;
  /** 分支导航放在全部消息操作之前，作为操作行最左侧内容。 */
  branchSwitcher?: ReactNode;
  actions?: ReactNode;
}

/** 操作行里的图标按钮（重试 / 分叉）：ghost 小按钮 + tooltip，aria-label 与 tooltip 同文。 */
function MetaActionButton({ icon: Icon, label, onClick }: { icon: LucideIcon; label: string; onClick: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground hover:text-foreground"
          onClick={onClick}
          aria-label={label}
        >
          <Icon className="size-3.5" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

type UsageKey = `chat.message.usage${'Model' | 'Input' | 'Cache' | 'Write' | 'Output' | 'Duration' | 'Rate'}`;
type UsageRow = [UsageKey, string];

function UsageDetails({ rows }: { rows: UsageRow[] }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const label = t('chat.message.usageDetails');

  useLayoutEffect(() => {
    if (!open) return;
    let timer: number | undefined;
    const close = () => setOpen(false);
    const trackPointer = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const target = event.target;
      if (target instanceof Node && (triggerRef.current?.contains(target) || contentRef.current?.contains(target))) {
        window.clearTimeout(timer);
        timer = undefined;
      } else if (timer === undefined) {
        // Allow crossing the gap between the icon and the portaled popover.
        timer = window.setTimeout(close, 120);
      }
    };
    const leaveWindow = (event: PointerEvent) => {
      if (!event.relatedTarget && event.pointerType !== 'touch') close();
    };
    document.addEventListener('pointermove', trackPointer, true);
    document.addEventListener('pointerout', leaveWindow, true);
    document.addEventListener('cebian-show-usage', close);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('pointermove', trackPointer, true);
      document.removeEventListener('pointerout', leaveWindow, true);
      document.removeEventListener('cebian-show-usage', close);
    };
  }, [open]);

  function show() {
    if (open) return;
    document.dispatchEvent(new Event('cebian-show-usage'));
    setOpen(true);
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={label}
          className="size-7 text-muted-foreground hover:text-foreground data-[state=open]:bg-muted"
          ref={triggerRef} onPointerEnter={show} onFocus={show} onClick={event => { event.preventDefault(); show(); }}>
          <Activity className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" collisionPadding={6} aria-label={label}
        ref={contentRef}
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => event.preventDefault()}
        className="w-fit max-w-[calc(100vw-12px)] select-text rounded-md border-0 bg-inverse px-3 py-1.5 text-xs text-inverse-foreground shadow-none">
        <dl className="space-y-0.5">
          {rows.map(([key, value]) => (
            <div key={key} className={key === 'chat.message.usageDuration' ? 'mt-1 flex justify-between gap-5 border-t border-inverse-foreground/20 pt-1' : 'flex justify-between gap-5'}>
              <dt className="shrink-0">{t(key)}</dt>
              <dd className="min-w-0 text-right wrap-anywhere">{value}</dd>
            </div>
          ))}
        </dl>
        <PopoverPrimitive.Arrow className="fill-inverse" />
      </PopoverContent>
    </Popover>
  );
}

function ReplyCompletionTime({ timestamp, localDay }: ReplyCompletion) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const locale = getDisplayLanguage() || undefined;
  const day = new Date(timestamp).setHours(0, 0, 0, 0);
  const today = new Date(localDay);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).getTime();
  const full = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' }).format(date);
  let label = full;
  if (day === localDay || day === yesterday) {
    const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short', hourCycle: 'h23' }).format(date);
    label = t(day === localDay ? 'chat.message.completedToday' : 'chat.message.completedYesterday', [time]);
  }
  return <time dateTime={date.toISOString()} title={full} className="whitespace-nowrap tabular-nums text-muted-foreground">{label}</time>;
}

export function MessageMetaRow({
  modelLabel, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, durationMs, text, getPlainText, getSpeakText, onRetry,
  onQuote, onFork, branchSwitcher, actions, completion,
}: MessageMetaProps) {
  const rows: UsageRow[] = [];
  const uncached = inputTokens ?? 0;
  const cached = cacheReadTokens ?? 0;
  const written = cacheWriteTokens ?? 0;
  const realInput = uncached + cached + written;
  if (modelLabel) rows.push(['chat.message.usageModel', modelLabel]);
  if (modelLabel || outputTokens !== undefined || inputTokens !== undefined) {
    rows.push(['chat.message.usageInput', inputTokens !== undefined ? formatTokens(realInput) : '—']);
    if (cached || written) rows.push(['chat.message.usageCache', `${formatTokens(uncached)} / ${formatTokens(cached)}`]);
    if (written) rows.push(['chat.message.usageWrite', formatTokens(written)]);
    rows.push(['chat.message.usageOutput', outputTokens !== undefined ? formatTokens(outputTokens) : '—']);
  }
  if (rows.length) {
    rows.push(['chat.message.usageDuration', durationMs !== undefined ? `${(durationMs / 1000).toFixed(1)} s` : '—']);
    rows.push(['chat.message.usageRate', durationMs && outputTokens !== undefined ? `${(outputTokens * 1000 / durationMs).toFixed(1)} t/s` : '—']);
  }
  if (!rows.length && !text && !onRetry && !onQuote && !onFork && !branchSwitcher && !completion && !actions) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1 text-[0.7rem] text-muted-foreground">
      {branchSwitcher}
      {text && <CopyButton text={getPlainText ?? text} label={t('chat.copyPlainText')} />}
      {text && <CopyButton text={text} label={t('chat.copySelectionMarkdown')} icon={Files} />}
      {onRetry && <MetaActionButton icon={RotateCcw} label={t('chat.message.retry')} onClick={onRetry} />}
      {onQuote && <MetaActionButton icon={Quote} label={t('chat.quoteReply')} onClick={onQuote} />}
      {onFork && <MetaActionButton icon={GitFork} label={t('chat.message.fork')} onClick={onFork} />}
      {text && getSpeakText && <SpeakButton getText={getSpeakText} />}
      {(rows.length > 0 || completion || actions) && (
        <span className="inline-flex items-center gap-1.5">
          {rows.length > 0 && <UsageDetails rows={rows} />}
          {actions}
          {completion && <ReplyCompletionTime {...completion} />}
        </span>
      )}
    </div>
  );
}
