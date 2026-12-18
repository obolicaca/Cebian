import '@/components/ui/action-menu.css';
import { useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';

import type { ThinkingLevel } from '@/lib/persistence/storage';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { t } from '@/lib/i18n';

// 运行时解析文案，让切换语言即时生效。
const LEVEL_LABELS: Record<ThinkingLevel, () => string> = {
  off: () => t('chat.thinking.levels.off'),
  minimal: () => t('chat.thinking.levels.minimal'),
  low: () => t('chat.thinking.levels.low'),
  medium: () => t('chat.thinking.levels.medium'),
  high: () => t('chat.thinking.levels.high'),
  xhigh: () => t('chat.thinking.levels.xhigh'),
  max: () => t('chat.thinking.levels.max'),
  ultra: () => t('chat.thinking.levels.ultra'),
};

interface ThinkingLevelSelectorProps {
  /** 当前档位（应为 levels 之一，由父级夹好） */
  level: ThinkingLevel;
  /** 当前模型支持的档位子集，按强度升序；只渲染这些 */
  levels: ThinkingLevel[];
  onSelect: (level: ThinkingLevel) => void;
}

export function ThinkingLevelSelector({
  level,
  levels,
  onSelect,
}: ThinkingLevelSelectorProps) {
  const [open, setOpen] = useState(false);
  const currentLabel = LEVEL_LABELS[level]();

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="xs"
          title={t('chat.thinking.label', [currentLabel])}
          className="h-7 min-w-0 shrink text-xs"
        >
          <span className="min-w-0 truncate">{t('chat.thinking.label', [currentLabel])}</span>
          <ChevronDown data-icon className="shrink-0" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="action-menu-surface" align="start">
        <div className="flex flex-col">
          {levels.map((value) => (
            <button
              key={value}
              className={cn(
                'action-menu-item w-full text-left select-none focus-visible:bg-accent',
                'hover:bg-accent hover:text-accent-foreground',
                level === value && 'bg-accent/50',
              )}
              onClick={() => {
                onSelect(value);
                setOpen(false);
              }}
            >
              {LEVEL_LABELS[value]()}
              <Check
                className={cn(
                  'ml-auto size-4 text-muted-foreground',
                  level === value ? 'opacity-100' : 'opacity-0',
                )}
              />
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
