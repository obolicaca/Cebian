import { Clock, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import type { TaskInput, TaskSchedule } from '@/lib/tasks/types';
import { defaultZone } from './schedule-form';

function TaskTemplates({ onSelect }: { onSelect: (draft: Partial<TaskInput>, requireTarget: boolean) => void }) {
  const zone = defaultZone();
  const templates = [
    {
      name: t('chat.taskManager.summaryName'),
      instruction: t('chat.taskManager.summaryPrompt'),
      schedule: { kind: 'daily', zone, expression: '0 9 * * *' },
      requireTarget: true,
    },
    {
      name: t('chat.taskManager.weeklyName'),
      instruction: t('chat.taskManager.weeklyPrompt'),
      schedule: { kind: 'weekly', zone, expression: '0 9 * * 1' },
      requireTarget: true,
    },
    {
      name: t('chat.taskManager.pointsName'),
      instruction: t('chat.taskManager.pointsPrompt'),
      schedule: { kind: 'url', url: '', match: 'prefix' },
      requireTarget: false,
    },
  ] satisfies { name: string; instruction: string; schedule: TaskSchedule; requireTarget: boolean }[];
  return (
    <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,240px),1fr))] gap-2.5">
      {templates.map(({ requireTarget, ...draft }) => {
        const Icon = draft.schedule.kind === 'url' ? Zap : Clock;
        return (
          <li key={draft.name} className="flex min-w-0 flex-col items-start gap-2 rounded-[10px] border bg-card p-3">
            <span className="grid size-[34px] place-items-center rounded-lg bg-primary/10 text-primary max-[410px]:size-7"><Icon aria-hidden className="size-[17px]" /></span>
            <h3 className="font-semibold wrap-anywhere">{draft.name}</h3>
            <p className="mt-[3px] wrap-anywhere text-muted-foreground">{draft.instruction}</p>
            <Button
              className="mt-auto min-h-[34px] rounded-lg"
              variant="outline"
              size="sm"
              onClick={() => onSelect(draft, requireTarget)}
            >
              {t('chat.taskManager.useTemplate')}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
export { TaskTemplates };
