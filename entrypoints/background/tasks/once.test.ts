import { fakeBrowser } from 'wxt/testing/fake-browser';
import { expect, it, vi } from 'vitest';
import { createOnceScheduler } from './once';

it('runs the saved instruction once when its alarm is delivered twice, and records the model result', async () => {
  fakeBrowser.reset();
  const execute = vi.fn(async () => 'done');
  const scheduler = createOnceScheduler(execute, async () => {});
  const when = Date.now() + 120000;
  const task = await scheduler.create({
    name: '摘要', instruction: '请摘要', when,
    model: { provider: 'custom:test', modelId: 'test' },
  });
  await Promise.all([scheduler.fire(task.id, when), scheduler.fire(task.id, when)]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect((await scheduler.list())[0]).toMatchObject({ name: '摘要', status: 'success', result: 'done' });
});
