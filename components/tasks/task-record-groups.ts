import type { TaskRun } from '@/lib/tasks/types';

type Group = 'day' | 'week' | 'month';
interface Filters { group: Group; task: string; status: string }

function groupDate(timestamp: number, group: Group) {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  if (group === 'week') date.setDate(date.getDate() - (date.getDay() + 6) % 7);
  if (group === 'month') date.setDate(1);
  return date.getTime();
}

function groupTaskRuns(runs: TaskRun[], filters: Filters) {
  const groups = new Map<number, TaskRun[]>();
  const matches = runs.filter(run => (!filters.task || filters.task === run.taskId)
    && (!filters.status || filters.status === run.status));
  matches.sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id));
  for (const run of matches) {
    const key = groupDate(run.startedAt, filters.group);
    const rows = groups.get(key);
    if (rows) rows.push(run);
    else groups.set(key, [run]);
  }
  return groups;
}

export { groupTaskRuns };
export type { Filters };
