import { expect, it } from 'vitest';
import type { TaskRun } from '@/lib/tasks/types';
import { groupTaskRuns } from './task-record-groups';

function run(id: string, day: number, hour: number, status: TaskRun['status'], taskId = 'old'): TaskRun {
  return { id, taskId, name: 'Saved name', model: { modelId: 'model', provider: 'provider' },
    approvalPolicy: 'ask', trigger: 'manual', startedAt: new Date(2026, 10, day, hour).getTime(), status };
}
const records = [run('first', 29, 9, 'failed'), run('december', 31, 8, 'failed'),
  run('latest', 29, 16, 'failed'), run('other', 29, 10, 'failed', 'other'), run('success', 30, 10, 'success')];

it('keeps same-day runs distinct in reverse order and combines task and status filters', () => {
  const groups = groupTaskRuns(records, { group: 'day', task: 'old', status: 'failed' });
  expect([...groups.values()].map(rows => rows.map(r => r.id))).toEqual([['december'], ['latest', 'first']]);
});

it('groups by local Monday and calendar month across month boundaries', () => {
  const sizes = (group: 'week' | 'month') => [...groupTaskRuns(records, { group, task: '', status: '' })]
    .map(([time, rows]) => [new Date(time).getDate(), rows.length]);
  expect(sizes('week')).toEqual([[30, 2], [23, 3]]);
  expect(sizes('month')).toEqual([[1, 1], [1, 4]]);
});
