import { ComposerToolTooltip } from './ComposerToolTooltip';
import { FileUp, FolderUp, Upload } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { ComposerModeMenu, ComposerModeOption } from './ComposerModeMenu';
import { ComposerFolderReview, type FolderSelection } from './ComposerFolderReview';
import { isFolderRelativePath } from '@/lib/agent/folder-attachment';
import { t } from '@/lib/i18n';
import { browser } from 'wxt/browser';
import { toast } from 'sonner';
import { filePicker, pickFiles, pickFolder, pickerCancelled } from '@/lib/browser/file-picker';

export function ComposerUploadButton({ disabled, accept, folderMaxBytes, onFiles, onFolder }: {
  disabled: boolean;
  accept: string;
  folderMaxBytes?: number;
  onFiles: (files: File[]) => void;
  onFolder: (selection: FolderSelection) => void;
}) {
  const label = t('chat.composer.upload');
  const [open, setOpen] = useState(false);
  const [openingFolder, setOpeningFolder] = useState(false);
  const [selection, setSelection] = useState<FolderSelection>();
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const reviewFolder = (folder: FolderSelection) => {
    if (!folder.files.length) { toast.info(t('chat.composer.emptyFolder')); return; }
    const seen = new Set<string>();
    const unavailable: string[] = [];
    const files = folder.files.filter(({ path, file }) => {
      if (!isFolderRelativePath(path) || seen.has(path)) {
        unavailable.push(path || file.name);
        return false;
      }
      seen.add(path);
      return true;
    }).sort((a, b) => a.path.localeCompare(b.path));
    setSelection({ ...folder, files, unavailable });
  };
  const [embedded, setEmbedded] = useState(false);

  useEffect(() => {
    let disposed = false;
    const refresh = async () => {
      const current = await browser.tabs.getCurrent();
      if (current?.id === undefined || !filePicker.showOpenFilePicker) return;
      const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
      if (!disposed) setEmbedded(active?.id !== current.id);
    };
    const detect = () => { void refresh().catch(() => {}); };
    detect();
    document.addEventListener('visibilitychange', detect);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', detect);
    };
  }, []);

  const openPicker = async () => {
    try {
      const files = await pickFiles(accept, true);
      if (files.length) onFiles(files);
    } catch (error) {
      if (pickerCancelled(error)) return;
      console.warn('[Upload picker]', error);
      toast.error(t('errors.openTabFailed'));
    }
  };

  const openFolder = async () => {
    setOpeningFolder(true);
    try {
      reviewFolder(await pickFolder());
    } catch (error) {
      if (!pickerCancelled(error)) toast.error(t('chat.composer.folderReadFailed'));
    } finally {
      setOpeningFolder(false);
    }
  };

  return (
    <>
      <Popover open={open && !disabled && !openingFolder} onOpenChange={setOpen}>
        <ComposerToolTooltip label={label}>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon-xs" aria-label={label} disabled={disabled || openingFolder} className="size-7">
              <Upload className="size-3.5" />
            </Button>
          </PopoverTrigger>
        </ComposerToolTooltip>
        <ComposerModeMenu label={label}>
          <ComposerModeOption icon={<FileUp className="size-4" aria-hidden="true" />} label={t('chat.composer.uploadFile')} onClick={() => {
            setOpen(false);
            if (embedded) void openPicker();
            else fileInput.current?.click();
          }} />
          <ComposerModeOption icon={<FolderUp className="size-4" aria-hidden="true" />} label={t('chat.composer.uploadFolder')} onClick={() => {
            setOpen(false);
            if (filePicker.showDirectoryPicker) void openFolder();
            else folderInput.current?.click();
          }} />
        </ComposerModeMenu>
      </Popover>
      <input hidden ref={fileInput} type="file" multiple accept={accept} aria-label={t('chat.composer.uploadFile')} disabled={disabled} onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = '';
        if (files.length) onFiles(files);
      }} />
      <input hidden ref={(input) => {
        input?.setAttribute('webkitdirectory', '');
        folderInput.current = input;
      }} type="file" aria-label={t('chat.composer.uploadFolder')} disabled={disabled} onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = '';
        if (!files.length) return;
        const name = files[0].webkitRelativePath.split('/')[0];
        reviewFolder({ name, files: files.map((file) => ({
          path: file.webkitRelativePath.startsWith(name + '/') ? file.webkitRelativePath.slice(name.length + 1) : '',
          file,
        })) });
      }} />
      {selection && <ComposerFolderReview selection={selection} maxBytes={folderMaxBytes} onClose={() => setSelection(undefined)} onConfirm={(folder) => {
        setSelection(undefined);
        if (!disabled) onFolder(folder);
      }} />}
    </>
  );
}
