import { taskDb } from '@/lib/persistence/task-db';
import { THINKING_LEVELS } from '@/lib/providers/thinking-levels';
import { t } from '@/lib/i18n';
import { latestDue, matchesTaskUrl, previewSchedule } from '@/lib/tasks/schedule';
import type { Task, TaskInput, TaskRun } from '@/lib/tasks/types';

type Start = { task: Task; run: TaskRun; execute: boolean };
const isActive = (run: TaskRun) => run.status === 'running' || run.status === 'waiting';
// 执行与取消可独立收尾。终态写库后，两边都完成前仍占用该任务。
const pendingRunWork = new Map<string, number>();
function occupiesTask(run: TaskRun) {
  return isActive(run) || pendingRunWork.has(run.id);
}

export async function isTaskSessionOccupied(sessionId: string) {
  return !!await taskDb.runs.where('sessionId').equals(sessionId).filter(occupiesTask).first();
}

function webUrl(url: string) {
  try { return ['https:', 'http:'].includes(new URL(url).protocol); } catch { return false; }
}
function sameSchedule(a: TaskInput['schedule'], b: TaskInput['schedule']) {
  if (a.kind === 'url' || b.kind === 'url') return a.kind === 'url' && b.kind === 'url' && a.url === b.url && a.match === b.match;
  if (a.zone !== b.zone) return false;
  if (a.kind === 'once' || b.kind === 'once') return a.kind === 'once' && b.kind === 'once' && a.when === b.when;
  if (a.kind === 'interval' || b.kind === 'interval') {
    return a.kind === 'interval' && b.kind === 'interval' && a.anchor === b.anchor && a.minutes === b.minutes;
  }
  return a.expression === b.expression;
}

function validate(input: TaskInput, now: number, existing?: Task) {
  if (!input?.name?.trim() || !(input.instruction?.trim() || input.selectedSkills?.length || input.slashPrompts?.length) ||
      !input.model?.provider || !input.model.modelId || !['ask','assist','full'].includes(input.approvalPolicy) ||
      (input.thinkingLevel !== undefined && !THINKING_LEVELS.includes(input.thinkingLevel)) ||
      (input.targetUrl && !webUrl(input.targetUrl))) throw new Error(t('chat.scheduledTasks.invalid'));
  const rule = input.schedule;
  if (rule.kind === 'url') {
    if (!webUrl(rule.url) || !['exact','prefix'].includes(rule.match)) throw new Error(t('chat.scheduledTasks.invalid'));
    return;
  }
  new Intl.DateTimeFormat('en', {timeZone:rule.zone});
  if (existing?.schedule.kind === 'once' && rule.kind === 'once' && existing.schedule.when === rule.when && !existing.nextAt) return;
  if (!previewSchedule(rule, now, 1).length) throw new Error(t('chat.scheduledTasks.invalid'));
}

export class TaskScheduler {
  constructor(private readonly execute: (task: Task, run: TaskRun) => Promise<string>,
    private readonly syncAlarm: (id: string) => Promise<void>) {}

  async save(input: TaskInput, id?: string, confirmationId?: string) {
    const saved = await taskDb.transaction('rw', taskDb.tasks, taskDb.confirmations, async () => {
      if (confirmationId) {
        const confirmed = await taskDb.confirmations.get(confirmationId);
        if (confirmed) return confirmed.taskId;
      }
      const now = Date.now();
      const existing = id ? await taskDb.tasks.get(id) : undefined;
      if (id && !existing) throw new Error(t('chat.scheduledTasks.missing'));
      validate(input, now, existing);
      const enabled = existing?.enabled ?? true;
      const samePlan = existing && sameSchedule(existing.schedule, input.schedule);
      const nextAt = samePlan ? existing.nextAt : enabled ? previewSchedule(input.schedule, now, 1)[0] : undefined;
      const task: Task = { ...input, name: input.name.trim(), id:existing?.id ?? crypto.randomUUID(),
        createdAt:existing?.createdAt ?? now, enabled, nextAt };
      await taskDb.tasks.put(task);
      if (confirmationId) await taskDb.confirmations.add({id:confirmationId, taskId:task.id});
      return task.id;
    });
    await this.syncAlarm(saved);
    return saved;
  }

  async toggle(id: string, enabled: boolean) {
    await taskDb.transaction('rw',taskDb.tasks,async () => {
      const task = await taskDb.tasks.get(id);
      if (!task || task.enabled === enabled) return;
      const now = Date.now();
      const nextAt = enabled ? previewSchedule(task.schedule, now, 1)[0] : undefined;
      if (enabled && task.schedule.kind === 'once' && !nextAt) throw new Error(t('chat.scheduledTasks.invalid'));
      await taskDb.tasks.update(id, { enabled, nextAt });
    });
    await this.syncAlarm(id);
  }
  async remove(id: string) {
    await taskDb.tasks.delete(id);
    await this.syncAlarm(id);
  }
  // All callers hold the same read/write transaction while checking and claiming this task.
  private async claim(task: Task, trigger: TaskRun['trigger'], pageUrl?: string, tabId?: number, scheduledAt?: number): Promise<Start> {
    const busy = await taskDb.runs.where('taskId').equals(task.id)
      .filter(occupiesTask).first();
    if (busy && trigger === 'manual') return { task, run:busy, execute:false };
    const run: TaskRun = { id:crypto.randomUUID(), taskId:task.id, sessionId:busy ? undefined : crypto.randomUUID(),
      trigger, startedAt:Date.now(), scheduledAt, pageUrl:pageUrl ?? task.targetUrl, tabId, name:task.name,
      model:task.model, thinkingLevel:task.thinkingLevel, approvalPolicy:task.approvalPolicy, status:busy ? 'skipped' : 'running' };
    if (busy) { run.endedAt = run.startedAt; run.result = t('chat.scheduledTasks.overlap'); }
    await taskDb.runs.add(run);
    if (run.sessionId) {
      const { id: _id, createdAt: _createdAt, enabled: _enabled, nextAt: _nextAt, ...input } = task;
      await taskDb.runInputs.add({ runId: run.id, input });
    }
    return { task, run, execute:!busy };
  }
  private dispatch(start: Start) {
    if (start.execute) {
      const release = retainTaskRun(start.run.id);
      void this.finish(start).finally(release).catch(error => console.error('[automatic-tasks]', error));
    }
    return start.run.id;
  }
  private async finish({task,run}: Start) {
    let status: 'success' | 'failed' = 'success';
    let result: string;
    try { result = await this.execute(task, run); }
    catch (error) { status = 'failed'; result = error instanceof Error ? error.message : String(error); }
    await taskDb.transaction('rw',taskDb.runs,async()=>{
      const current = await taskDb.runs.get(run.id);
      if (current && isActive(current)) {
        await taskDb.runs.update(run.id, {status,result:result.slice(0,2000),unread:status==='failed',endedAt:Date.now(),permission:undefined});
      }
    });
  }
  async due(id: string) {
    const start = await taskDb.transaction('rw',taskDb.tasks,taskDb.runs,taskDb.runInputs,async () => {
      const task = await taskDb.tasks.get(id);
      const now = Date.now();
      if (!task?.enabled || task.nextAt === undefined || task.nextAt > now) return;
      const at = latestDue(task.schedule,task.nextAt,now);
      const nextAt = previewSchedule(task.schedule,now,1)[0];
      await taskDb.tasks.update(id, {nextAt, enabled: nextAt !== undefined});
      return this.claim(task,'schedule',task.targetUrl,undefined,at);
    });
    if (start) this.dispatch(start);
    await this.syncAlarm(id);
  }
  async manual(id: string, page?: {tabId:number;url:string}) {
    const start = await taskDb.transaction('rw',taskDb.tasks,taskDb.runs,taskDb.runInputs,async()=>{
      const task = await taskDb.tasks.get(id);
      if (!task) throw new Error(t('chat.scheduledTasks.missing'));
      if (task.schedule.kind==='url' && (!page || !matchesTaskUrl(task.schedule,page.url))) throw new Error(t('chat.scheduledTasks.choosePage'));
      return this.claim(task,'manual',page?.url,page?.tabId);
    });
    return this.dispatch(start);
  }
  async navigate(tabId:number, url:string, reload=false) {
    const starts = await taskDb.transaction('rw',taskDb.tasks,taskDb.runs,taskDb.runInputs,taskDb.navigation,async()=>{
      const previous = await taskDb.navigation.get(tabId);
      if (previous?.suppressed) return [];
      const matches = (await taskDb.tasks.toArray()).filter(task=>task.enabled && matchesTaskUrl(task.schedule,url));
      if (!matches.length) {
        if (previous) await taskDb.navigation.delete(tabId);
        return [];
      }
      const page = new URL(url);
      const location = page.origin+page.pathname;
      if (previous?.url===location) return [];
      await taskDb.navigation.put({tabId,url:location});
      const starts: Start[] = [];
      for (const task of matches) {
        if (!reload && !matchesTaskUrl(task.schedule,previous?.url ?? '')) {
          starts.push(await this.claim(task,'url',url,tabId));
        }
      }
      return starts;
    });
    return starts.map(start=>this.dispatch(start));
  }
}

export function retainTaskRun(runId: string): () => void {
  pendingRunWork.set(runId, (pendingRunWork.get(runId) ?? 0) + 1);
  return () => {
    const count = pendingRunWork.get(runId)!;
    if (count === 1) pendingRunWork.delete(runId);
    else pendingRunWork.set(runId, count - 1);
  };
}
