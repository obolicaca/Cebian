import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { taskDb } from '@/lib/persistence/task-db';
import { TaskScheduler } from './scheduler';

it('executes a single confirmed task once across concurrent confirmations and duplicate alarms', async () => {
  vi.useFakeTimers({toFake:['Date']});
  try {
    const execute = vi.fn(async () => 'done');
    const scheduler = new TaskScheduler(execute, async () => {});
    const when = Date.now() + 120000;
    const input = { name:'summary', instruction:'summarize', approvalPolicy:'ask',
      schedule:{kind:'once',when,zone:'UTC'}, model:{provider:'test',modelId:'test'} } as const;
    const [id, second] = await Promise.all([scheduler.save(input,undefined,'confirm'),scheduler.save(input,undefined,'confirm')]);
    expect(second).toBe(id);
    vi.setSystemTime(when);
    await Promise.all([scheduler.due(id),scheduler.due(id)]);
    await vi.waitFor(async () => expect(await taskDb.runs.where('status').equals('success').count()).toBe(1));
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await taskDb.runs.toArray())[0]).toMatchObject({ name:'summary',status:'success',result:'done' });
    expect((await taskDb.tasks.get(id))?.enabled).toBe(false);
  } finally { vi.useRealTimers(); }
});
