import { useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useChatAppearance } from '@/hooks/useChatAppearance';
import { chatAppearanceStyle } from '@/lib/ui/chat-appearance';
import { MAX_FOLDER_BYTES, MAX_FOLDER_FILES } from '@/lib/agent/folder-attachment';
import { t } from '@/lib/i18n';
import { formatBytes } from '@/lib/utils';

export interface FolderSelection {
  name: string;
  files: { path: string; file: File }[];
  unavailable?: string[];
}

export function ComposerFolderReview({ selection, maxBytes = MAX_FOLDER_BYTES, onClose, onConfirm }: {
  selection: FolderSelection;
  maxBytes?: number;
  onClose: () => void;
  onConfirm: (selection: FolderSelection) => void;
}) {
  const appearance = useChatAppearance();
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set());
  const files = selection.files.filter(({ path }) => !excluded.has(path));
  const size = files.reduce((sum, { file }) => sum + file.size, 0);
  const overLimit = files.length > MAX_FOLDER_FILES || size > maxBytes;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent style={appearance ? chatAppearanceStyle(appearance) : undefined}
        className="chat-menu-text max-w-lg gap-3 p-4">
        <DialogHeader className="min-w-0 pe-6">
          <DialogTitle className="chat-menu-text truncate" title={selection.name}>{selection.name}</DialogTitle>
          <DialogDescription>
            {t('chat.composer.folderSelection', files.length)} · {formatBytes(size)}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[min(40vh,22rem)] overflow-auto rounded-md border p-1">
          {selection.files.map(({ path }) => (
            <label key={path} className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 hover:bg-accent">
              <Checkbox className="mt-0.5" checked={!excluded.has(path)} onCheckedChange={(included) => {
                setExcluded((previous) => {
                  const next = new Set(previous);
                  if (included === true) next.delete(path);
                  else next.add(path);
                  return next;
                });
              }} />
              <span className="min-w-0 break-all">{path}</span>
            </label>
          ))}
          {selection.unavailable?.map((path, index) => (
            <div key={index} className="flex items-start gap-2 px-2 py-1.5 text-muted-foreground">
              <Checkbox disabled className="mt-0.5" aria-label={t('chat.composer.folderUnavailable')} />
              <span className="min-w-0 break-all">{path} · {t('chat.composer.folderUnavailable')}</span>
            </div>
          ))}
        </div>
        {overLimit && <p role="status" className="text-destructive">
          {t('chat.composer.folderLimit', [MAX_FOLDER_FILES, formatBytes(maxBytes)])}
        </p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
          <Button disabled={!files.length || overLimit} onClick={() => onConfirm({ name: selection.name, files })}>
            {t('chat.composer.addFolder')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
