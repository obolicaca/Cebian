import { useContext } from 'react';
import type { TaskStatus } from '@/lib/agent/task-activity';
import { t } from '@/lib/i18n';
import { TaskRunningDotsContext } from '@/lib/ui/chat-appearance';
import { cn } from '@/lib/utils';

function taskStatusLabel(status: TaskStatus) {
  return status === 'running' ? t('common.session.running') : t(`common.taskActivity.${status}`);
}

function TaskStatusDot({ status, className }: { status?: TaskStatus; className?: string }) {
  const showRunning = useContext(TaskRunningDotsContext);
  if (!status || (status === 'running' && !showRunning)) return null;
  const label = taskStatusLabel(status);
  return <span role="img" aria-label={label} title={label}
    className={cn('inline-block size-[7px] shrink-0 rounded-full ring-1 ring-background',
      status === 'running' ? 'bg-green-500 motion-safe:animate-pulse' : 'bg-orange-500', className)} />;
}

export { TaskStatusDot, taskStatusLabel };
