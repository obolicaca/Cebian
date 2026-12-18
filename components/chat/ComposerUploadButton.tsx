import { ComposerToolTooltip } from './ComposerToolTooltip';
import { FileUp, FolderUp, Upload } from 'lucide-react';
import { LibraryIcon } from '@/components/common/LibraryIcon';
import { LibraryPicker, type LibraryPick } from './LibraryPicker';
import { useState } from 'react';
import { BrowserFilePicker } from '@/components/common/BrowserFilePicker';
import { Button } from '@/components/ui/button';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { ComposerModeMenu, ComposerModeOption } from './ComposerModeMenu';
import { ComposerFolderReview, type FolderSelection } from './ComposerFolderReview';
import { isFolderRelativePath } from '@/lib/agent/folder-attachment';
import { t } from '@/lib/i18n';
import { toast } from 'sonner';

/** 过滤非法或重复路径并按路径排序；空目录提示后返回 null。 */
function filterFolderSelection(folder: FolderSelection): FolderSelection | null {
  if (!folder.files.length) {
    toast.info(t('chat.composer.emptyFolder'));
    return null;
  }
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
  return { ...folder, files, unavailable };
}

function ComposerUploadButton({ disabled, accept, folderMaxBytes, onFiles, onFolder, onLibrary, focusEditor }: {
  disabled: boolean;
  accept: string;
  folderMaxBytes?: number;
  onLibrary: (picks: LibraryPick[]) => Promise<void>;
  focusEditor: () => void;
  onFiles: (files: File[]) => void;
  onFolder: (selection: FolderSelection) => void;
}) {
  const label = t('chat.composer.upload');
  const [open, setOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [selection, setSelection] = useState<FolderSelection>();

  const reviewFolder = (folder: FolderSelection) => {
    const reviewed = filterFolderSelection(folder);
    if (reviewed) setSelection(reviewed);
  };
  const showFileError = (error: unknown) => {
    console.warn('[Upload picker]', error);
    toast.error(t('errors.openTabFailed'));
  };

  return (
    <>
      <BrowserFilePicker kind="files" accept={accept} multiple label={t('chat.composer.uploadFile')}
        disabled={disabled} onSelect={onFiles} onError={showFileError}>
        {(files) => (
          <BrowserFilePicker kind="folder" label={t('chat.composer.uploadFolder')} disabled={disabled}
            onSelect={reviewFolder} onError={() => toast.error(t('chat.composer.folderReadFailed'))}>
            {(folder) => (
              <Popover open={open && !disabled && !folder.picking} onOpenChange={setOpen}>
                <ComposerToolTooltip label={label}>
                  <PopoverTrigger asChild>
                    <Button variant="ghost" size="icon-xs" aria-label={label} disabled={disabled || folder.picking} className="size-7">
                      <Upload className="size-3.5" />
                    </Button>
                  </PopoverTrigger>
                </ComposerToolTooltip>
                <ComposerModeMenu label={label}>
                  <ComposerModeOption icon={<FileUp className="size-4" aria-hidden="true" />} label={t('chat.composer.uploadFile')} disabled={!files.ready} onClick={() => {
                    setOpen(false);
                    files.open();
                  }} />
                  <ComposerModeOption icon={<FolderUp className="size-4" aria-hidden="true" />} label={t('chat.composer.uploadFolder')} onClick={() => {
                    setOpen(false);
                    folder.open();
                  }} />
                  <ComposerModeOption icon={<LibraryIcon className="size-4" />} label={t('chat.libraryPicker.title')} onClick={() => {
                    setOpen(false);
                    setLibraryOpen(true);
                  }} />
                </ComposerModeMenu>
              </Popover>
            )}
          </BrowserFilePicker>
        )}
      </BrowserFilePicker>
      {libraryOpen && <LibraryPicker onConfirm={onLibrary} onClose={() => {
        setLibraryOpen(false);
        requestAnimationFrame(focusEditor);
      }} />}
      {selection && <ComposerFolderReview selection={selection} maxBytes={folderMaxBytes} onClose={() => setSelection(undefined)} onConfirm={(folder) => {
        setSelection(undefined);
        if (!disabled) onFolder(folder);
      }} />}
    </>
  );
}

export { ComposerUploadButton };
