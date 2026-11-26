import { ComposerToolTooltip } from './ComposerToolTooltip';
import { Upload } from 'lucide-react';
import type { ChangeEventHandler } from 'react';
import { buttonVariants } from '@/components/ui/button';
import { t } from '@/lib/i18n';

export function ComposerUploadButton({ disabled, accept, onChange }: {
  disabled: boolean;
  accept: string;
  onChange: ChangeEventHandler<HTMLInputElement>;
}) {
  const label = t('chat.composer.uploadFile');
  return (
    <ComposerToolTooltip label={label}>
      <span className={buttonVariants({
        variant: 'ghost',
        size: 'icon-xs',
        className: 'relative size-7 has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50 has-disabled:pointer-events-none has-disabled:opacity-50',
      })}>
        <Upload aria-hidden="true" className="size-3.5" />
        <input type="file" multiple accept={accept} aria-label={label} disabled={disabled}
          className="absolute inset-0 size-full cursor-pointer opacity-0" onChange={onChange} />
      </span>
    </ComposerToolTooltip>
  );
}
