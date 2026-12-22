import { useId, useState, type ReactNode } from 'react';
import { ChevronRight, Download, Loader2, Check, X, Ban } from 'lucide-react';
import { t } from '@/lib/i18n';
import { FileLinkIcon } from '@/components/common/FileLinkIcon';
import { Button } from '@/components/ui/button';
import { browser } from 'wxt/browser';
import { toast } from 'sonner';
import { downloadFile } from '@/lib/browser/downloads';
import { vfs } from '@/lib/persistence/vfs';
import { fileOutputHash } from '@/lib/tools/file-output';

interface ToolCardImage {
  data: string;
  mimeType: string;
}

interface ToolOutputFileRowProps {
  href: string;
  filename: string;
  downloading: boolean;
  onDownload: () => void;
  /** 左侧图标：默认复用主题化的 FileLinkIcon，溢写日志等场景可传自定义图标。 */
  icon?: ReactNode;
  /** 文件名旁的次级说明（如相对路径或「完整输出日志」）。 */
  subLabel?: string;
  /** 文件名是否使用等宽字体（溢写日志文件名用等宽更清晰）。 */
  mono?: boolean;
  /** `card` 用于文件列表内置顶卡片，`row` 用于独立通栏行。 */
  variant?: 'row' | 'card';
  rowTestId?: string;
  downloadTestId?: string;
}

/** 工具卡片共用的产物 / 日志文件行：统一文件图标、文件名样式与轻量化下载按钮。 */
function ToolOutputFileRow({
  href,
  filename,
  downloading,
  onDownload,
  icon,
  subLabel,
  mono = false,
  variant = 'row',
  rowTestId,
  downloadTestId,
}: ToolOutputFileRowProps) {
  const linkId = useId();
  const isCard = variant === 'card';
  return (
    <div
      data-testid={rowTestId}
      className={
        isCard
          ? 'flex items-center gap-1.5 rounded-md border border-border/50 bg-card px-2 py-1 hover:border-border transition-colors'
          : 'flex items-center gap-1.5 px-3 py-1.5 bg-muted/20'
      }
    >
      <span className={`shrink-0 text-muted-foreground ${isCard ? 'text-[0.85rem]' : 'text-[0.95rem]'}`} aria-hidden="true">
        {icon ?? <FileLinkIcon kind="file" />}
      </span>
      <a
        id={linkId}
        dir="ltr"
        className={`min-w-0 flex-1 inline-flex items-baseline gap-1.5 truncate rounded px-1 py-0.5 -mx-0.5 text-foreground/90 hover:text-foreground hover:underline decoration-muted-foreground/60 underline-offset-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${isCard ? '' : 'hover:bg-accent/60'} ${mono ? 'font-mono text-[0.72rem]' : 'text-xs font-medium'}`}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        title={subLabel ? `${filename} — ${subLabel}` : filename}
      >
        <span className="truncate">{filename}</span>
        {subLabel && (
          <span className="truncate font-mono text-[0.68rem] font-normal text-muted-foreground/75">
            {subLabel}
          </span>
        )}
      </a>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="h-6 px-2 gap-1 text-[0.7rem] text-muted-foreground hover:text-foreground shrink-0"
        aria-describedby={linkId}
        data-testid={downloadTestId}
        disabled={downloading}
        onClick={onDownload}
      >
        {downloading
          ? <Loader2 className="size-3 animate-spin" aria-hidden="true" />
          : <Download className="size-3" aria-hidden="true" />}
        <span>{t('common.download')}</span>
      </Button>
    </div>
  );
}

interface ToolCardProps {
  label: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  args: string;
  result?: string;
  images?: ToolCardImage[];
  outputFilePath?: string;
}

function ToolCard({ label, status, args, result, images, outputFilePath }: ToolCardProps) {
  const bodyId = useId();
  const [open, setOpen] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const filename = outputFilePath?.split('/').pop();

  async function downloadOutput(path: string, name: string) {
    setDownloading(true);
    try {
      await downloadFile(
        name,
        async () => {
          if (!(await vfs.stat(path)).isFile()) throw new Error('Expected a regular file');
          const data = await vfs.readFile(path);
          if (!(data instanceof Uint8Array)) throw new Error('Expected file bytes');
          return data;
        },
        'application/octet-stream',
      );
    } catch {
      toast.error(t('common.downloadFailed'));
    } finally {
      setDownloading(false);
    }
  }

  return (
    <div className="border border-border/80 rounded-lg overflow-hidden text-[0.8rem] min-w-0 bg-card">
      {/* Header — always visible */}
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        className="w-full flex items-center gap-2 px-3 py-2 bg-card hover:bg-accent/40 transition-colors text-left cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={() => setOpen(!open)}
      >
        {/* Status icon */}
        {status === 'running' && (
          <Loader2 className="size-3.5 text-primary animate-spin shrink-0" aria-hidden="true" />
        )}
        {status === 'done' && (
          <Check className="size-3.5 text-success shrink-0" aria-hidden="true" />
        )}
        {status === 'error' && (
          <X className="size-3.5 text-destructive shrink-0" aria-hidden="true" />
        )}
        {/* Tool cancelled mid-run: neutral gray stopped icon — cancelling isn't an error */}
        {status === 'cancelled' && (
          <Ban className="size-3.5 text-muted-foreground shrink-0" aria-hidden="true" />
        )}

        {/* Label */}
        <span className="flex-1 text-foreground/85 truncate">{label}</span>

        {/* Chevron */}
        <ChevronRight
          className={`size-3.5 text-muted-foreground/60 shrink-0 transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
          aria-hidden="true"
        />
      </button>
      {/* Expandable body */}
      {open && (
        <div id={bodyId} className="border-t border-border/50 overflow-hidden bg-muted/15">
          {/* Output file */}
          {outputFilePath && filename && (
            <ToolOutputFileRow
              href={browser.runtime.getURL('/vfs.html' as never) + fileOutputHash(outputFilePath)}
              filename={filename}
              downloading={downloading}
              onDownload={() => void downloadOutput(outputFilePath, filename)}
            />
          )}

          {/* Arguments */}
          <div className={`px-3 py-2.5 ${outputFilePath && filename ? 'border-t border-border/50' : ''}`}>
            <div className="text-[0.68rem] text-muted-foreground mb-1.5 font-medium">{t('chat.tool.args')}</div>
            <pre className="text-xs text-foreground/85 whitespace-pre-wrap break-all font-mono">
              <code>{args}</code>
            </pre>
          </div>

          {/* Result (if available) */}
          {(result || (images && images.length > 0)) && (
            <div className="px-3 py-2.5 border-t border-border/50">
              <div className="text-[0.68rem] text-muted-foreground mb-1.5 font-medium">{t('chat.tool.result')}</div>
              {result && (
                <pre className="text-xs text-foreground/85 whitespace-pre-wrap break-all font-mono max-h-48 overflow-y-auto">
                  <code>{result}</code>
                </pre>
              )}
              {images?.map((img, i) => (
                <img
                  key={i}
                  src={`data:${img.mimeType};base64,${img.data}`}
                  className="mt-2 rounded border border-border max-w-full"
                  alt="Tool result"
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export { ToolCard, ToolOutputFileRow };
