import { openExtensionTab } from '@/lib/browser/tab-actions';
import { fileOutputHash } from '@/lib/tools/file-output';
import { CircleAlert, Folder, Info, PencilLine } from 'lucide-react';
import { TaskSelect } from '@/components/tasks/TaskSelect';
import { useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import { BrowserFilePicker } from '@/components/common/BrowserFilePicker';
import { Input } from '@/components/ui/input';
import { attachmentInput, useAttachmentTarget, type LibraryAttachment } from './useAttachmentTarget';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { VfsTargetChanged } from '@/lib/persistence/vfs';
import { t } from '@/lib/i18n';
import {
  listLibraryTree, uploadLibraryItems, UPLOADS_ROOT, WORKSPACES_ROOT,
  type LibraryFileEntry, type LibraryUploadInput, type LibraryUploadResult,
} from '@/lib/library/files';

interface LibraryUploadProps {
  kind: 'files' | 'folder';
  attachment?: LibraryAttachment;
  dismiss?: AbortSignal;
  returnToEditor?: boolean;
  initial: string;
  onClose: () => void;
  onLatest: (path?: string) => void;
}

function LibraryUpload({ kind, initial, onClose, onLatest, attachment, dismiss, returnToEditor }: LibraryUploadProps) {
  const [directories, setDirectories] = useState<LibraryFileEntry[]>([]);
  const [destination, setDestination] = useState(initial === '/' || initial === WORKSPACES_ROOT ? UPLOADS_ROOT : initial);
  const [savedPath, setSavedPath] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState<{ input: LibraryUploadInput; result: LibraryUploadResult }>();
  const submitting = useRef(false);
  const nameId = useId();
  const nameField = useRef<HTMLInputElement>(null);
  const target = useAttachmentTarget(attachment, destination);
  const title = attachment ? t('vfs.library.saveAttachment') : t(kind === 'files' ? 'chat.composer.uploadFile' : 'chat.composer.uploadFolder');

  useEffect(() => {
    let active = true;
    void listLibraryTree().then(entries => {
      if (!active) return;
      const writable = entries.filter(entry => entry.isDirectory && (entry.path.startsWith(UPLOADS_ROOT + '/') || entry.sessionTitle !== undefined));
      setDirectories(writable.sort((left, right) => left.path.localeCompare(right.path)));
      setDestination(path => writable.some(entry => entry.path === path) ? path : UPLOADS_ROOT);
    }).catch(() => { if (active) setError(t('vfs.library.actionFailed')); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!dismiss) return;
    const cancel = () => { if (!submitting.current) onClose(); };
    if (dismiss.aborted) cancel();
    else dismiss.addEventListener('abort', cancel, { once: true });
    return () => dismiss.removeEventListener('abort', cancel);
  }, [dismiss, onClose]);

  async function submit(input: LibraryUploadInput, retry?: LibraryUploadResult) {
    if (submitting.current || attachment?.signal.aborted || (attachment && !retry && (!target.target || target.needsDecision))) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await uploadLibraryItems(destination, input, attachment && !retry
        ? { target: target.target, overwrite: target.overwrite } : { retry });
      if (!result.items.length) return;
      if (attachment && result.failedCount && !result.savedCount) {
        const failure = result.items.find(item => item.status === 'failed');
        setError(failure?.error || t('vfs.library.actionFailed'));
        target.refresh();
        return;
      }
      if (result.failedCount || (attachment && result.indexError)) {
        setAttempt({ input, result });
        return;
      }
      const saved = result.items.filter(item => item.status === 'saved' && !item.isDirectory);
      const first = 'name' in input ? result.items[0] : saved[0];
      // 独立聊天标签页关闭弹窗后会切回网页，先让用户看到保存结果。
      if (returnToEditor && first?.status === 'saved') {
        setSavedPath(first.path);
        return;
      }
      onClose();
      if (attachment && first?.status === 'saved') {
        toast.success(t('vfs.library.attachmentSaved'), {
          style: { pointerEvents: 'auto' },
          action: { label: t(first.isDirectory ? 'vfs.library.viewDirectory' : 'vfs.library.viewFile'), onClick: () => onLatest(first.path) },
        });
        return;
      }
      toast.success(saved.length ? t('vfs.library.uploaded', [String(saved.length)]) : t('vfs.library.folderUploaded'), {
        action: { label: t('vfs.library.viewLatest'), onClick: () => onLatest(first?.status === 'saved' ? first.path : undefined) },
      });
    } catch (cause) {
      setError(t(cause instanceof VfsTargetChanged ? 'vfs.library.targetChanged' : 'vfs.library.actionFailed'));
      if (attachment && !retry) target.refresh();
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const items = attempt?.result.items ?? [];
  const reported = attachment ? items.filter(item => !item.isDirectory) : items;
  const failures = reported.filter(item => item.status === 'failed').length;
  const details = attachment ? [...items].sort((a, b) => Number(a.status === 'saved') - Number(b.status === 'saved')) : items;

  const controls = ({ ready, picking, open }: { ready: boolean; picking: boolean; open: () => void }) =>
    <Button type="button" disabled={!ready || picking || busy} onClick={open}>{title}</Button>;
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent className="rounded-[10px] bg-popover p-4 sm:p-5 [&>[data-slot=dialog-close]]:top-4 sm:[&>[data-slot=dialog-close]]:top-5 sm:max-w-md max-h-[90vh] overflow-y-auto grid-cols-[minmax(0,1fr)]" showCloseButton={!busy}>
      {savedPath ? <>
        <DialogHeader>
          <DialogTitle>{t('vfs.library.attachmentSaved')}</DialogTitle>
          <DialogDescription className="break-all">{savedPath}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => onLatest(savedPath)}>{t('vfs.library.viewFile')}</Button>
          <Button autoFocus onClick={onClose}>{t('chat.imageEditor.resume')}</Button>
        </DialogFooter>
      </> : <>
      <DialogHeader className="gap-1 text-left">
        <DialogTitle className="pr-6 leading-6">{title}</DialogTitle>
        <DialogDescription className={attachment ? 'break-words text-[13px]' : 'sr-only'}>
          {attachment?.description ?? t('vfs.library.saveTo')}
        </DialogDescription>
      </DialogHeader>
      <label className="grid min-w-0 gap-2 text-[13px] font-semibold">
        {t('vfs.library.destination')}
        <span className="relative min-w-0">
          <TaskSelect className="inline-flex! h-[38px] min-w-0 items-center py-0! pl-9! font-normal" title={destination}
            value={destination} disabled={busy || !!attempt}
            onChange={event => {
              setDestination(event.target.value);
              if (attachment) { target.refresh(); setError(undefined); }
            }}>
            <option value={UPLOADS_ROOT}>{t('vfs.library.uploads')} · {UPLOADS_ROOT}</option>
            {destination !== UPLOADS_ROOT && !directories.some(entry => entry.path === destination) &&
              <option value={destination}>{destination}</option>}
            {directories.map(entry =>
              <option key={entry.path} value={entry.path}>{entry.sessionTitle ? entry.sessionTitle + ' · ' : ''}{entry.path}</option>)}
          </TaskSelect>
          <Folder aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        </span>
      </label>
      {attachment && <div className="grid min-w-0 gap-2">
        <label htmlFor={nameId} className="text-[13px] font-semibold">
          {t(target.folder ? 'vfs.library.folderName' : 'vfs.library.fileName')}
        </label>
        <div className="relative">
          <Input id={nameId} ref={nameField} value={target.displayName} disabled={busy || !!attempt}
            readOnly={target.overwrite} autoComplete="off" aria-invalid={!!target.error}
            className="h-[38px] rounded-[6px] pr-10 shadow-none data-[conflict=true]:border-primary"
            data-conflict={target.needsDecision}
            onChange={event => { target.rename(event.target.value); setError(undefined); }} />
          {!target.overwrite && !attempt && <Button variant="ghost" size="icon-sm" disabled={busy}
            className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground"
            aria-label={t('vfs.library.renameItem')} onClick={() => {
              const input = nameField.current;
              if (!input) return;
              const dot = input.value.lastIndexOf('.');
              input.focus();
              input.setSelectionRange(0, !target.folder && dot > 0 ? dot : input.value.length);
            }}><PencilLine className="size-3.5" /></Button>}
        </div>
        {!attempt && target.error && <p role="alert" className="text-sm text-destructive">{target.error}</p>}
        {!attempt && target.conflict && target.target && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
          <span role="status" className="flex min-w-0 items-center gap-1.5 text-muted-foreground [overflow-wrap:anywhere]">
            {target.overwrite || target.needsDecision
              ? <CircleAlert aria-hidden className="size-4 shrink-0 text-primary" />
              : <Info aria-hidden className="size-4 shrink-0" />}
            {target.overwrite ? t('vfs.library.replaceWarning', [target.target.path]) : target.needsDecision
              ? t('vfs.library.nameTaken') : t('vfs.library.nameSuggested')}
          </span>
          <div className="ml-auto flex flex-wrap justify-end gap-x-3">
            {target.overwrite ? <Button variant="ghost" size="xs" className="px-0" disabled={busy}
              onClick={target.cancelOverwrite}>{t('common.back')}</Button> : <>
              {target.needsDecision && <Button variant="ghost" size="xs" className="px-0 text-primary" disabled={busy}
                title={target.target.suggestion} onClick={target.acceptSuggestion}>{t('vfs.library.useSuggestion')}</Button>}
              {target.target.canOverwrite && <Button variant="ghost" size="xs" className="px-0" disabled={busy}
                onClick={target.confirmOverwrite}>{t('vfs.library.overwrite')}</Button>}
            </>}
          </div>
        </div>}
      </div>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {attempt && <div className="space-y-2 text-sm" role="status">
        {attempt.result.indexError && <p className="text-destructive">{t('vfs.library.indexFailed')}</p>}
        <p>{t(attachment ? 'vfs.library.filesPartial' : 'vfs.library.uploadPartial', [String(reported.length - failures), String(failures)])}</p>
        <ul className="max-h-36 overflow-auto">
          {details.map(item => <li key={item.relativePath} className={item.status === 'failed' ? 'break-all text-destructive' : 'break-all text-muted-foreground'}>
            {item.status === 'saved' ? item.path : item.relativePath + ' · ' + (item.error || t('vfs.library.uploadItemFailed'))}
          </li>)}
        </ul>
      </div>}
      <DialogFooter className="mt-1 flex-row flex-wrap justify-end"><Button variant="outline" disabled={busy} onClick={onClose}>{t('common.cancel')}</Button>
        {attempt ? <Button disabled={busy} onClick={() => void submit(attempt.input, attempt.result)}>{t('vfs.library.retryUpload')}</Button>
          : attachment ? <Button disabled={busy || !target.target || target.needsDecision || !!target.error} variant={target.overwrite ? 'destructive' : 'default'}
            onClick={() => void submit(attachmentInput(attachment.source, target.displayName))}>
            {busy ? t('vfs.library.saving') : target.overwrite ? t('vfs.library.confirmOverwrite') : t('common.save')}
          </Button>
          : kind === 'files' ? <BrowserFilePicker kind="files" label={title} accept="" multiple disabled={busy}
            onSelect={files => void submit({ files })} onError={() => setError(t('vfs.library.actionFailed'))}>{controls}</BrowserFilePicker>
            : <BrowserFilePicker kind="folder" label={title} disabled={busy}
              onSelect={folder => void submit(folder)} onError={() => setError(t('vfs.library.actionFailed'))}>{controls}</BrowserFilePicker>}
      </DialogFooter>
      </>}
    </DialogContent>
  </Dialog>;
}

async function viewSavedItem(path?: string) {
  if (!path) return;
  try {
    const { id: windowId } = await chrome.windows.getCurrent();
    await openExtensionTab(chrome.runtime.getURL('/vfs.html') + fileOutputHash(path), { windowId });
  } catch {
    toast.error(t('errors.openTabFailed'));
  }
}

export { LibraryUpload, viewSavedItem };
