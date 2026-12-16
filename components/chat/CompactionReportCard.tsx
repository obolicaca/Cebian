import { useEffect, useState } from 'react';
import { Archive, ChevronRight, FoldVertical, RotateCcw, Scissors } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/common/CopyButton';
import { MarkdownRenderer } from '@/components/common/MarkdownRenderer';
import { t } from '@/lib/i18n';
import { CONTEXT_ARCHIVE_DIR } from '@/lib/persistence/vfs-paths';
import { formatCompactCount } from '@/lib/utils';

interface CompactionReportCardProps {
  summary: string;
  dropped?: boolean;
  strategy?: 'full' | 'light';
  tokensBefore?: number;
  tokensAfter?: number;
  durationMs?: number;
  prunedCount?: number;
  archivedCount?: number;
  focus?: string;
  archivePaths?: readonly string[];
  /** 仅最新一条非轻量摘要且会话空闲时提供；点击「补充重点重新压缩」后触发。 */
  onRecompact?: (focus: string) => void;
}

/** 格式化压缩耗时：轻量微压缩显示 `<0.1s`，十秒内保留一位小数，十秒以上取整秒。 */
function formatCompactionDuration(ms: number | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 100) return '<0.1s';
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}

/** 截掉 `/workspaces/<sessionId>/` 前缀，卡片内展示紧凑的 `.context-archive/...` 相对路径。 */
function shortArchivePath(path: string): string {
  const marker = `/${CONTEXT_ARCHIVE_DIR}/`;
  const idx = path.indexOf(marker);
  return idx >= 0 ? path.slice(idx + 1) : path;
}

/**
 * 可展开的压缩结果卡片：
 * - 收起态：紧凑的居中胶囊分割条，直接展示压缩前后 Token 对比、节省百分比与耗时；
 * - 展开态：展示结构化摘要正文、保留重点标签、归档原件索引，以及「补充重点重新压缩」入口。
 */
export function CompactionReportCard({
  summary,
  dropped,
  strategy,
  tokensBefore,
  tokensAfter,
  durationMs,
  prunedCount,
  archivedCount,
  focus,
  archivePaths,
  onRecompact,
}: CompactionReportCardProps) {
  const [open, setOpen] = useState(false);
  const [editingFocus, setEditingFocus] = useState(false);
  const [focusDraft, setFocusDraft] = useState(focus ?? '');

  // 会话进入运行态或该卡片不再是最新摘要时收起编辑框，防止提交失效重压请求。
  const canRecompact = onRecompact !== undefined;
  useEffect(() => {
    if (!canRecompact) setEditingFocus(false);
  }, [canRecompact]);

  const isLight = strategy === 'light';
  const isDroppedOnly = !isLight && Boolean(dropped);
  const title = isDroppedOnly
    ? t('chat.compaction.droppedDivider')
    : isLight
      ? t('chat.compaction.lightDivider')
      : t('chat.compaction.divider');

  const hasStats =
    typeof tokensBefore === 'number' &&
    typeof tokensAfter === 'number' &&
    Number.isFinite(tokensBefore) &&
    Number.isFinite(tokensAfter) &&
    tokensBefore > 0 &&
    tokensAfter >= 0 &&
    tokensAfter < tokensBefore;

  const savedPercent = hasStats
    ? Math.max(1, Math.min(99, Math.round(((tokensBefore - tokensAfter) / tokensBefore) * 100)))
    : null;
  const durationLabel = formatCompactionDuration(durationMs);

  const trimmedSummary = summary.trim();
  const displayArchives = (archivePaths ?? []).filter(Boolean);
  const effectiveArchivedCount =
    typeof archivedCount === 'number' && archivedCount > 0
      ? archivedCount
      : displayArchives.length;

  const submitRecompact = () => {
    if (!onRecompact) return;
    onRecompact(focusDraft.trim());
    setEditingFocus(false);
  };

  return (
    <div className="my-1.5" role="region" aria-label={title}>
      <div className="flex items-center gap-2 select-none">
        <div className="h-px flex-1 bg-border/80" />
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          className="inline-flex min-w-0 max-w-full flex-wrap items-center justify-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2.5 py-0.5 text-[0.72rem] font-medium text-muted-foreground transition-colors hover:border-border hover:bg-muted/75 hover:text-foreground"
        >
          {isDroppedOnly || isLight
            ? <Scissors className="size-3 shrink-0" aria-hidden="true" />
            : <FoldVertical className="size-3 shrink-0" aria-hidden="true" />}
          <span className="truncate">{title}</span>
          {hasStats && (
            <span className="font-mono text-[0.68rem] tabular-nums text-foreground/80">
              {formatCompactCount(tokensBefore)} → {formatCompactCount(tokensAfter)}
            </span>
          )}
          {savedPercent !== null && (
            <span className="rounded-full bg-emerald-500/12 px-1.5 py-px font-mono text-[0.65rem] tabular-nums text-emerald-700 dark:text-emerald-400">
              {t('chat.compaction.savedPercent', [String(savedPercent)])}
            </span>
          )}
          {durationLabel && (
            <span className="font-mono text-[0.68rem] tabular-nums text-muted-foreground/80">
              {durationLabel}
            </span>
          )}
          <ChevronRight
            className={`size-3 shrink-0 transition-transform duration-200 ${open ? 'rotate-90' : ''}`}
            aria-hidden="true"
          />
        </button>
        <div className="h-px flex-1 bg-border/80" />
      </div>

      {open && (
        <div className="mt-2 rounded-lg border border-border/80 bg-card/60 p-3 text-xs shadow-2xs space-y-2.5">
          {/* Metadata strip: focus instruction, pruned count, archive count */}
          {(focus || (typeof prunedCount === 'number' && prunedCount > 0) || effectiveArchivedCount > 0) && (
            <div className="flex flex-wrap items-center gap-1.5 text-[0.72rem] text-muted-foreground">
              {focus && (
                <span className="inline-flex max-w-full items-center rounded-md border border-primary/25 bg-primary/10 px-2 py-0.5 text-primary [overflow-wrap:anywhere]">
                  {t('chat.compaction.focus', [focus])}
                </span>
              )}
              {typeof prunedCount === 'number' && prunedCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-2 py-0.5">
                  <Scissors className="size-3 shrink-0" aria-hidden="true" />
                  {t('chat.compaction.prunedItems', prunedCount)}
                </span>
              )}
              {effectiveArchivedCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/50 px-2 py-0.5">
                  <Archive className="size-3 shrink-0" aria-hidden="true" />
                  {t('chat.compaction.archivedFiles', [String(effectiveArchivedCount)])}
                </span>
              )}
            </div>
          )}

          {/* Structured summary body */}
          {trimmedSummary ? (
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[0.72rem] font-medium text-muted-foreground">
                  {t('chat.compaction.summaryHeading')}
                </span>
                <CopyButton text={trimmedSummary} />
              </div>
              <div className="max-h-72 overflow-y-auto rounded-md border border-border/60 bg-background/80 px-3 py-2 text-foreground/90 chat-text-small">
                <MarkdownRenderer content={trimmedSummary} normalizeMath />
              </div>
            </div>
          ) : (
            <p className="text-[0.74rem] text-muted-foreground">
              {t('chat.compaction.emptySummary')}
            </p>
          )}

          {/* Archived paths list */}
          {displayArchives.length > 0 && (
            <div className="space-y-1">
              <div className="text-[0.72rem] font-medium text-muted-foreground">
                {t('chat.compaction.archiveHeading')}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {displayArchives.map((path) => (
                  <span
                    key={path}
                    title={path}
                    className="inline-flex max-w-full items-center gap-1 rounded border border-border/60 bg-muted/40 px-1.5 py-0.5 font-mono text-[0.68rem] text-muted-foreground"
                  >
                    <Archive className="size-2.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">{shortArchivePath(path)}</span>
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Re-compact with custom focus action */}
          {canRecompact && (
            <div className="border-t border-border/60 pt-2">
              {editingFocus ? (
                <div className="space-y-2">
                  <input
                    type="text"
                    value={focusDraft}
                    autoFocus
                    onChange={(event) => setFocusDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                        event.preventDefault();
                        submitRecompact();
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        setEditingFocus(false);
                      }
                    }}
                    placeholder={t('chat.compactionPrompt.focusPlaceholder')}
                    aria-label={t('chat.compactionPrompt.focusLabel')}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/70 focus:border-primary focus:outline-none"
                  />
                  <div className="flex items-center justify-end gap-1.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setEditingFocus(false)}
                      className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      type="button"
                      variant="default"
                      size="xs"
                      onClick={submitRecompact}
                      className="h-7 px-2.5 text-xs"
                    >
                      {t('chat.compaction.recompactSubmit')}
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    setFocusDraft(focus ?? '');
                    setEditingFocus(true);
                  }}
                  className="h-7 gap-1.5 px-2.5 text-xs"
                >
                  <RotateCcw className="size-3" aria-hidden="true" />
                  {t('chat.compaction.recompact')}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
