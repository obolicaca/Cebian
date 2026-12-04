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
    <ul className="divide-y">
      {templates.map(({ requireTarget, ...draft }) => (
        <li key={draft.name} className="grid gap-2 py-3 text-sm">
          <strong>{draft.name}</strong>
          <p className="text-muted-foreground">{draft.instruction}</p>
          <Button
            className="justify-self-start"
            variant="outline"
            size="sm"
            onClick={() => onSelect(draft, requireTarget)}
          >
            {t('chat.taskManager.useTemplate')}
          </Button>
        </li>
      ))}
    </ul>
  );
}
export { TaskTemplates };
