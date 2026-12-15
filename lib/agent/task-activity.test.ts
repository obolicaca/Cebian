import { afterEach, expect, it, vi } from 'vitest';
import { TaskActivity, summarizeTasks } from './task-activity';

afterEach(() => { vi.useRealTimers(); });

it('counts sessions once, excluding the current chat and preferring waits', () => {
  const activity = new TaskActivity();
  activity.start('current');
  const task = activity.start('automatic');
  task.open(4);
  task.open(5);
  task.wait('approval', 5);
  activity.start('other');
  expect(summarizeTasks(activity.snapshot(), 'current')).toEqual({ running: 1, waiting: 1, status: 'approval' });
  expect(summarizeTasks(activity.snapshot(), 'automatic')).toEqual({ running: 2, waiting: 0, status: 'running' });
  expect(summarizeTasks([], 'other')).toEqual({ running: 0, waiting: 0 });
});

it('publishes live waits and ignores closed tabs and late callbacks across runs', () => {
  vi.useFakeTimers();
  const activity = new TaskActivity();
  const changes = vi.fn();
  activity.onChange = changes;
  const run = activity.start('a');
  run.open(1)?.();
  run.wait('approval', 2);
  expect(activity.snapshot()[0]).toMatchObject({ status: 'approval', waitingTab: 2, tabs: [] });
  activity.close(2);
  expect(activity.snapshot()[0].waitingTab).toBeUndefined();
  run.wait('answer');
  expect(activity.snapshot()[0].status).toBe('answer');
  run.wait(undefined);
  const late = run.open(1);
  activity.close(1);
  late?.();
  expect(activity.snapshot()[0].tabs).toEqual([]);
  const finish = run.open(2);
  run.end();
  expect(activity.snapshot()).toEqual([]);
  const fresh = activity.start('a');
  fresh.open(2)?.();
  vi.advanceTimersByTime(300);
  fresh.open(2);
  finish?.();
  run.end();
  vi.advanceTimersByTime(600);
  expect(changes).toHaveBeenLastCalledWith(activity.snapshot());
  expect(activity.snapshot()[0]).toMatchObject({ status: 'running', tabs: [2] });
});

it('keeps overlapping calls independent and transfers only the fading page', () => {
  vi.useFakeTimers();
  const activity = new TaskActivity();
  const run = activity.start('a');
  const first = run.open(1);
  const second = run.open(1);
  const parallel = run.open(2);
  second?.();
  vi.advanceTimersByTime(600);
  expect(activity.snapshot()[0].tabs).toEqual([1, 2]);
  first?.();
  vi.advanceTimersByTime(400);
  expect(new Set(activity.snapshot()[0].tabs)).toEqual(new Set([1, 2]));
  const next = run.open(3);
  expect(activity.snapshot()[0].tabs).toEqual([2, 3]);
  parallel?.();
  next?.();
  vi.advanceTimersByTime(500);
  expect(activity.snapshot()[0].tabs).toEqual([]);
});
