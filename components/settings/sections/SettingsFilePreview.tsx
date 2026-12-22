import { useEffect, useState } from 'react';
import { t } from '@/lib/i18n';
import { loadView, releaseView } from '@/entrypoints/vfs/lib/load-view';
import { FileView } from '@/entrypoints/vfs/ui/FileView';
import type { ViewState } from '@/entrypoints/vfs/types';
import { normalizePath } from '@/lib/persistence/vfs';
import { vfs } from '@/lib/persistence/vfs';
import { downloadFile } from '@/lib/browser/downloads';
import { toast } from 'sonner';

export function SettingsFilePreview({ path }: { path: string }) {
  const [view, setView] = useState<ViewState>();
  const absolute = normalizePath(path);
  useEffect(() => {
    const controller = new AbortController();
    let held: ViewState | undefined;
    void loadView(absolute, controller.signal).then(next => {
      if (controller.signal.aborted) return releaseView(next);
      held = next;
      setView(next);
    });
    return () => { controller.abort(); if (held) releaseView(held); };
  }, [absolute]);
  return <div className="flex h-full min-h-0 flex-col">
    <div className="flex items-center justify-between border-b px-3 py-2 text-xs">
      <span className="truncate">{path.split('/').pop()}</span>
      <button className="ml-auto mr-3 shrink-0 underline" onClick={async () => {
        try {
          await downloadFile(
            absolute.split('/').pop() || 'file',
            async () => (await vfs.readFile(absolute)) as unknown as Uint8Array,
            'application/octet-stream',
          );
        } catch { toast.error(t('common.downloadFailed')); }
      }}>{t('common.download')}</button>
      <a className="shrink-0 underline" target="_blank" rel="noreferrer" href={browser.runtime.getURL('/vfs.html') + '#' + encodeURIComponent(absolute)}>VFS ↗</a>
    </div>
    <div className="relative flex-1 overflow-auto">{view?.kind === 'file' && view.path === absolute
      ? <FileView path={absolute} media={view.media} mode="preview" />
      : <p className="p-4">{view?.kind === 'error' ? view.message : t('common.loading')}</p>}</div>
  </div>;
}
