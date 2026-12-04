import { browser } from 'wxt/browser';
import { onceTasks } from '@/lib/persistence/storage';
import type { OnceTask, OnceTaskInput } from '@/lib/tasks/once';
import { t } from '@/lib/i18n';

export const alarmPrefix = 'cebian:once:';

export function createOnceScheduler(execute: (task: OnceTask) => Promise<string>,
  arm = (task: OnceTask) => browser.alarms.create(alarmPrefix + task.id, { when: task.when })) {
  // Serialize claims and updates, but release the lock before calling the model.
  let pending = Promise.resolve();
  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const next = pending.then(action);
    pending = next.then(() => {}, () => {});
    return next;
  }

  async function save(task: OnceTask) {
    const all = await onceTasks.getValue();
    await onceTasks.setValue([task, ...all.filter(item => item.id !== task.id)]);
  }

  function create(input: OnceTaskInput) {
    return serialize(async () => {
      if (!input?.name?.trim() || !input.instruction?.trim() || !input.model?.modelId || !input.model.provider ||
          !Number.isFinite(input.when) || input.when <= Date.now()) throw new Error(t('chat.scheduledTasks.invalid'));
      const task: OnceTask = { name: input.name.trim(), instruction: input.instruction.trim(),
        when: input.when, model: input.model, id: crypto.randomUUID(), sessionId: crypto.randomUUID(), status: 'scheduled' };
      await save(task);
      try {
        await arm(task);
      } catch (error) {
        await onceTasks.setValue((await onceTasks.getValue()).filter(item => item.id !== task.id));
        throw error;
      }
      return task;
    });
  }

  async function fire(id: string, now: number) {
    const task = await serialize(async () => {
      const item = (await onceTasks.getValue()).find(task => task.id === id);
      if (item?.status !== 'scheduled' || item.when > now) return;
      const claimed: OnceTask = { ...item, status: 'running', startedAt: now };
      await save(claimed);
      return claimed;
    });
    if (!task) return;
    try {
      task.result = (await execute(task)).slice(0, 1000);
      task.status = 'success';
    } catch (error) {
      task.status = 'failed';
      task.result = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
    }
    task.endedAt = Date.now();
    await serialize(() => save(task));
  }
  function restore() {
    return serialize(async () => {
      for (const task of await onceTasks.getValue()) {
        if (task.status === 'running') {
          await save({ ...task, status: 'failed', endedAt: Date.now(), result: t('chat.scheduledTasks.interrupted') });
        } else if (task.status === 'scheduled' && !await browser.alarms.get(alarmPrefix + task.id)) {
          await arm(task);
        }
      }
    });
  }
  return { create, fire, restore, list: () => onceTasks.getValue() };
}
