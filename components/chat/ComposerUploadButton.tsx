import { ComposerToolTooltip } from './ComposerToolTooltip';
import { Upload } from 'lucide-react';
import { useEffect, useState } from 'react';
import { buttonVariants } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import { browser } from 'wxt/browser';
import { toast } from 'sonner';
import { filePicker, pickFiles, pickerCancelled } from '@/lib/browser/file-picker';

export function ComposerUploadButton({ disabled, accept, onFiles }: {
  disabled: boolean;
  accept: string;
  onFiles: (files: File[]) => void;
}) {
  const label = t('chat.composer.uploadFile');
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

  return (
    <ComposerToolTooltip label={label}>
      <span className={buttonVariants({
        variant: 'ghost',
        size: 'icon-xs',
        className: 'relative size-7 has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50 has-disabled:pointer-events-none has-disabled:opacity-50',
      })}>
        <Upload aria-hidden="true" className="size-3.5" />
        {embedded ? <button type="button" aria-label={label} disabled={disabled}
          className="absolute inset-0 size-full cursor-pointer opacity-0" onClick={() => void openPicker()} /> :
          <input type="file" multiple accept={accept} aria-label={label} disabled={disabled}
            className="absolute inset-0 size-full cursor-pointer opacity-0" onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              if (files.length) onFiles(files);
            }} />}
      </span>
    </ComposerToolTooltip>
  );
}
