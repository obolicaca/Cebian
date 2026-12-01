import { useRef, useState } from 'react';
import { Check, ChevronDown, ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react';

import type { ApprovalPolicy } from '@/lib/agent/approval-policy';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { ComposerModeHint, ComposerModeMenu, ComposerModeOption, composerControlText, useComposerModeHintAbove } from './ComposerModeMenu';

const policyIcons = {
  ask: ShieldQuestion,
  assist: ShieldCheck,
  full: ShieldAlert,
} satisfies Record<ApprovalPolicy, typeof ShieldQuestion>;

const fullAccessColor = 'text-destructive hover:text-destructive';

const policies = [
  { value: 'ask', label: 'chat.approval.ask', description: 'chat.approval.askDescription' },
  { value: 'assist', label: 'chat.approval.assist', description: 'chat.approval.assistDescription' },
  { value: 'full', label: 'chat.approval.full', description: 'chat.approval.fullDescription' },
] as const;

interface ApprovalPolicySelectorProps {
  policy: ApprovalPolicy;
  onSelect: (policy: ApprovalPolicy) => void;
  disabled?: boolean;
}

export function ApprovalPolicySelector({ policy, onSelect, disabled }: ApprovalPolicySelectorProps) {
  const [open, setOpen] = useState(false);
  const [hintOffset, setHintOffset] = useState(0);
  const keyboardOpen = useRef(false);
  const label = t(`chat.approval.${policy}`);
  const ActiveIcon = policyIcons[policy];
  const hintAbove = useComposerModeHintAbove();

  return (
    <Popover open={open && !disabled} onOpenChange={next => { if (!next || !disabled) setOpen(next); }}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className={cn('h-7 shrink-0 text-xs font-medium', policy === 'full' && fullAccessColor)}
          aria-label={label}
          title={label}
          aria-disabled={disabled || undefined}
          onPointerDown={() => { keyboardOpen.current = false; }}
          onKeyDown={event => {
            if (!['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) return;
            if (disabled) {
              event.preventDefault();
              return;
            }
            keyboardOpen.current = true;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setOpen(true);
            }
          }}
        >
          <ActiveIcon className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          <span className={cn('hidden @min-[384px]/composer:inline', composerControlText)}>{label}</span>
          <ChevronDown className="hidden @min-[384px]/composer:block" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <ComposerModeMenu label={label} fitContent onOpenAutoFocus={event => {
        if (!(event.target instanceof HTMLElement)) return;
        event.preventDefault();
        const selected = keyboardOpen.current
          ? event.target.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
          : null;
        (selected ?? event.target).focus();
      }}>
        <div className="relative">
          {policies.map(({ value, label, description }) => {
            const Icon = policyIcons[value];
            return (
              <Tooltip key={value} disableHoverableContent>
                <TooltipTrigger asChild>
                  <ComposerModeOption
                    compact
                    className={value === 'full' ? fullAccessColor : undefined}
                    icon={
                      <span className="grid size-[22px] shrink-0 place-items-center" aria-hidden="true">
                        <Icon className="size-4" />
                      </span>
                    }
                    trailingIcon={<Check className={cn('ml-auto size-4', value !== 'full' && 'text-muted-foreground', value !== policy && 'invisible')} aria-hidden="true" />}
                    label={t(label)}
                    aria-pressed={value === policy}
                    disabled={disabled}
                    onPointerEnter={event => setHintOffset(event.currentTarget.offsetTop)}
                    onFocus={event => setHintOffset(event.currentTarget.offsetTop)}
                    onClick={() => {
                      setOpen(false);
                      onSelect(value);
                    }}
                  />
                </TooltipTrigger>
                <ComposerModeHint
                  above={hintAbove}
                  offset={hintOffset}
                  onEscapeKeyDown={() => setOpen(false)}
                >
                  <p>{t(description)}</p>
                </ComposerModeHint>
              </Tooltip>
            );
          })}
        </div>
      </ComposerModeMenu>
    </Popover>
  );
}
