import { ChevronDown, Shield } from 'lucide-react';

import type { ApprovalPolicy } from '@/lib/agent/approval-policy';
import { t } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

const POLICIES = ['ask', 'assist', 'full'] satisfies ApprovalPolicy[];

interface ApprovalPolicySelectorProps {
  policy: ApprovalPolicy;
  onSelect: (policy: ApprovalPolicy) => void;
  disabled?: boolean;
}

export function ApprovalPolicySelector({ policy, onSelect, disabled }: ApprovalPolicySelectorProps) {
  const labels = {
    ask: t('chat.approval.ask'),
    assist: t('chat.approval.assist'),
    full: t('chat.approval.full'),
  };
  const descriptions = {
    ask: t('chat.approval.askDescription'),
    assist: t('chat.approval.assistDescription'),
    full: t('chat.approval.fullDescription'),
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="h-7 shrink-0"
          aria-label={labels[policy]}
          title={labels[policy]}
          disabled={disabled}
        >
          <Shield className="size-3.5" aria-hidden="true" />
          <span className="hidden @min-[384px]/composer:inline">{labels[policy]}</span>
          <ChevronDown className="hidden @min-[384px]/composer:block" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" collisionPadding={8} className="w-72 max-w-(--radix-dropdown-menu-content-available-width)">
        <DropdownMenuRadioGroup value={policy}>
          {POLICIES.map((value) => (
            <DropdownMenuRadioItem
              key={value}
              value={value}
              textValue={labels[value]}
              onSelect={() => onSelect(value)}
            >
              <span className="min-w-0">
                <span className="block font-medium">{labels[value]}</span>
                <span className="block text-xs text-muted-foreground">{descriptions[value]}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
