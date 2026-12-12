import { Download } from 'lucide-react';
import { ConversationMessages } from '@/components/chat/ConversationMessages';
import { MarkdownRenderer } from '@/components/common/MarkdownRenderer';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import type { LibraryFavorite } from '@/lib/library/favorites';

function LibrarySnapshot({ favorite, onPreview, onDownload }: {
  favorite: LibraryFavorite;
  onPreview: (path: string) => void;
  onDownload: (path: string, name: string) => void;
}) {
  if (favorite.kind === 'snippet') return <div className="py-4 [overflow-wrap:anywhere]">
    {favorite.markdown ? <MarkdownRenderer content={favorite.markdown} /> : <p className="whitespace-pre-wrap">{favorite.text}</p>}
  </div>;
  const files = Object.entries(favorite.files ?? {});
  return <div className="space-y-5 py-4">
    <div className="turn-navigation-transcript @container flex flex-col gap-4">
      <ConversationMessages messages={favorite.messages ?? []} sessionId={favorite.sessionId}
        archivedFilePaths={favorite.files ?? {}} />
    </div>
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
