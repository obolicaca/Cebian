import { Download } from 'lucide-react';
import { toast } from 'sonner';
import { MarkdownRenderer } from '@/components/common/MarkdownRenderer';
import { Button } from '@/components/ui/button';
import { extractUserAttachments, extractUserText, getAssistantText } from '@/lib/agent/message-helpers';
import { displayQuotedText } from '@/lib/agent/quote-tokens';
import { describeTabReferences } from '@/lib/agent/tab-references';
import { downloadFile } from '@/lib/browser/downloads';
import { t } from '@/lib/i18n';
import type { LibraryFavorite } from '@/lib/library/favorites';

function LibrarySnapshot({ favorite, onPreview, onDownload }: {
  favorite: LibraryFavorite;
  onPreview: (path: string) => void;
  onDownload: (path: string, name: string) => void;
}) {
  const files = Object.entries(favorite.files ?? {});
  const paths = files.map(([original]) => original);
  return <div className="space-y-5 py-4">
    {favorite.messages?.flatMap((message, index) => {
      if (message.role === 'user') {
        const text = displayQuotedText(describeTabReferences(extractUserText(message)));
        const { files, images, recordings } = extractUserAttachments(message);
        const downloadInline = (name: string, content: string, mime: string) => {
          void downloadFile(name, content, mime).catch(() => toast.error(t('vfs.library.actionFailed')));
        };
        return [<div key={index} className="ml-auto w-fit max-w-[95%] rounded-2xl border border-border px-3 py-2">
          {text && <div className="whitespace-pre-wrap break-words">{text}</div>}
          {images.map((image, imageIndex) => <img key={imageIndex} className="mt-2 max-h-64 max-w-full rounded-md object-contain"
            alt={t('vfs.library.snapshotImage')} src={`data:${image.mimeType};base64,${image.data}`} />)}
          {files.map((file, index) => file.content === undefined
            ? <p key={index} className="mt-1 break-all text-xs text-muted-foreground">{file.name}</p>
            : <Button key={index} variant="ghost" size="sm" className="mt-1 max-w-full"
                onClick={() => downloadInline(file.name, file.content!, file.type || 'text/plain')}>
                <Download /><span className="truncate">{file.name}</span></Button>)}
          {recordings.map((recording, index) => <Button key={index} variant="ghost" size="sm" className="mt-1 max-w-full"
            onClick={() => downloadInline(recording.name, recording.json, 'application/json')}>
            <Download /><span className="truncate">{recording.name}</span></Button>)}
        </div>];
      }
      if (message.role !== 'assistant') return [];
      const text = getAssistantText(message);
      if (!text) return [];
      return [<div key={index} className="min-w-0">
        <p className="mb-2 text-xs font-medium text-muted-foreground">Cebian Agent</p>
        <div data-speech-content className="chat-text-body chat-font">
          <MarkdownRenderer content={text} normalizeMath archivedFilePaths={favorite.files} fileOutputPaths={paths} />
        </div>
      </div>];
    })}
    {files.length > 0 && <section className="space-y-2 border-t border-border pt-4">
      <h3 className="text-sm font-medium">{t('vfs.library.snapshotFiles')}</h3>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {files.map(([original, path]) => {
          const name = original.split('/').at(-1) ?? original;
          return <li key={original} className="flex min-w-0 items-center justify-between gap-2 px-2 py-1">
            <Button variant="ghost" size="sm" className="min-w-0" title={original}
              onClick={() => onPreview(path)}><span className="truncate">{name}</span></Button>
            <Button variant="ghost" size="icon-xs" aria-label={t('common.download')}
              onClick={() => onDownload(path, name)}><Download /></Button>
          </li>;
        })}
      </ul>
    </section>}
  </div>;
}

export { LibrarySnapshot };
