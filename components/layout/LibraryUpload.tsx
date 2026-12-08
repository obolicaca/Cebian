import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { BrowserFilePicker } from '@/components/common/BrowserFilePicker';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { t } from '@/lib/i18n';
import {
  listLibraryTree, uploadLibraryItems, UPLOADS_ROOT, WORKSPACES_ROOT,
  type LibraryFileEntry, type LibraryUploadInput, type LibraryUploadResult,
} from '@/lib/library/files';

interface LibraryUploadProps {
  kind: 'files' | 'folder';
  initial: string;
  onClose: () => void;
  onLatest: (path?: string) => void;
}

function LibraryUpload({ kind, initial, onClose, onLatest }: LibraryUploadProps) {
  const [directories, setDirectories] = useState<LibraryFileEntry[]>([]);
  const [destination, setDestination] = useState(initial === '/' || initial === WORKSPACES_ROOT ? UPLOADS_ROOT : initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState<{ input: LibraryUploadInput; result: LibraryUploadResult }>();
  const title = t(kind === 'files' ? 'chat.composer.uploadFile' : 'chat.composer.uploadFolder');

  useEffect(() => {
    let active = true;
    void listLibraryTree().then(entries => {
      if (!active) return;
      const writable = entries.filter(entry => entry.isDirectory && (entry.path.startsWith(UPLOADS_ROOT + '/') || entry.sessionTitle !== undefined));
      setDirectories(writable.sort((left, right) => left.path.localeCompare(right.path)));
      setDestination(path => writable.some(entry => entry.path === path) ? path : UPLOADS_ROOT);
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, []);

  async function submit(input: LibraryUploadInput, retry?: LibraryUploadResult) {
    setBusy(true);
    setError(false);
    try {
      const result = await uploadLibraryItems(destination, input, { retry });
      if (!result.items.length) return;
      if (result.failedCount) {
        setAttempt({ input, result });
        return;
      }
      const saved = result.items.filter(item => item.status === 'saved' && !item.isDirectory);
      const first = 'name' in input ? result.items[0] : saved[0];
      onClose();
      toast.success(saved.length ? t('vfs.library.uploaded', [String(saved.length)]) : t('vfs.library.folderUploaded'), {
        action: { label: t('vfs.library.viewLatest'), onClick: () => onLatest(first?.status === 'saved' ? first.path : undefined) },
      });
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  const controls = ({ ready, picking, open }: { ready: boolean; picking: boolean; open: () => void }) =>
    <Button type="button" disabled={!ready || picking || busy} onClick={open}>{title}</Button>;
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className="sm:max-w-md" showCloseButton={!busy}>
      <DialogHeader><DialogTitle>{title}</DialogTitle>
        <DialogDescription className="sr-only">{t('vfs.library.saveTo')}</DialogDescription>
      </DialogHeader>
      <label className="grid min-w-0 gap-2 text-sm font-medium">
        {t('vfs.library.saveTo')}
        <select className="library-select w-full min-w-0" value={destination} disabled={busy || !!attempt}
          onChange={event => setDestination(event.target.value)}>
          <option value={UPLOADS_ROOT}>{UPLOADS_ROOT}</option>
          {destination !== UPLOADS_ROOT && !directories.some(entry => entry.path === destination) &&
            <option value={destination}>{destination}</option>}
          {directories.map(entry =>
            <option key={entry.path} value={entry.path}>{entry.sessionTitle ? entry.sessionTitle + ' · ' : ''}{entry.path}</option>)}
        </select>
      </label>
      {error && <p role="alert" className="text-sm text-destructive">{t('vfs.library.actionFailed')}</p>}
      {attempt && <div className="space-y-2 text-sm" role="status">
        <p>{t('vfs.library.uploadPartial', [String(attempt.result.savedCount), String(attempt.result.failedCount)])}</p>
        <ul className="max-h-36 overflow-auto">
          {attempt.result.items.map(item => <li key={item.relativePath} className={item.status === 'failed' ? 'break-all text-destructive' : 'break-all text-muted-foreground'}>
            {item.status === 'saved' ? item.path : item.relativePath + ' · ' + (item.error || t('vfs.library.uploadItemFailed'))}
          </li>)}
        </ul>
      </div>}
      <DialogFooter><Button variant="outline" disabled={busy} onClick={onClose}>{t('common.cancel')}</Button>
        {attempt ? <Button disabled={busy} onClick={() => void submit(attempt.input, attempt.result)}>{t('vfs.library.retryUpload')}</Button>
          : kind === 'files' ? <BrowserFilePicker kind="files" label={title} accept="" multiple disabled={busy}
            onSelect={files => void submit({ files })} onError={() => setError(true)}>{controls}</BrowserFilePicker>
            : <BrowserFilePicker kind="folder" label={title} disabled={busy}
              onSelect={folder => void submit(folder)} onError={() => setError(true)}>{controls}</BrowserFilePicker>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

export { LibraryUpload };
