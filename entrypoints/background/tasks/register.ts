import { isExtensionPageSender } from '@/lib/ipc/sender';
import { runResult } from './run-result';
import { buildTextPrefix, extractImages } from '@/lib/agent/attachments';
import { wrapComposerDisplay } from '@/lib/agent/composer-display';
import { wrapUserRequest } from '@/lib/agent/prompt-envelope';
import { buildSelectedSkillNamesBlock } from '@/lib/ai-config/selected-skills';
import { buildSlashPromptBlock } from '@/lib/ai-config/slash-prompt';
import { initI18n, t } from '@/lib/i18n';
import {
  customProviders,
  lastSelectedThinkingLevel,
  providerCredentials,
  userInstructions as userInstructionsStorage,
  type ThinkingLevel,
} from '@/lib/persistence/storage';
import { taskActivity } from '@/lib/agent/task-activity';
import { taskDb, withTaskBackupLock } from '@/lib/persistence/task-db';
import { isUsableModel } from '@/lib/providers/usable-models';
import { TASK_BACKUP_RESYNC, type Task, type TaskAction, type TaskRun } from '@/lib/tasks/types';
import { sessionManager } from '../chat/session-manager';
import { appendSessionMessage, sessionStore } from '../chat/session-store';
import type { UserMessage } from '@earendil-works/pi-ai';
import { TaskScheduler } from './scheduler';
import { migrateOnceTasks } from './migrate';
import { withTaskPages } from './task-page';
import { registerTaskApprovals, handleRunControl } from './approval';

const alarmPrefix = 'cebian:once:'; // Keep alarms from the original single-run build.

async function executeTask(task: Task, run: TaskRun): Promise<string> {
  const sessionId = run.sessionId!;
  const defaultLevel: ThinkingLevel = 'medium';
  const fields = {
    id: sessionId,
    title: run.name,
    model: run.model.modelId,
    provider: run.model.provider,
    approvalPolicy: run.approvalPolicy,
    userInstructions: '',
    thinkingLevel: run.thinkingLevel ?? defaultLevel,
    origin: 'task' as const,
  };
  let sessionCreated = false;
  const activity = taskActivity.start(sessionId);
  try {
    const [creds, providers, instructions, thinkingLevel] = await Promise.all([
      providerCredentials.getValue(), customProviders.getValue(), userInstructionsStorage.getValue(),
      run.thinkingLevel ?? lastSelectedThinkingLevel.getValue(),
    ]);
    fields.userInstructions = instructions || '';
    fields.thinkingLevel = thinkingLevel ?? defaultLevel;
    if (!isUsableModel(run.model, creds, providers)) throw new Error(t('errors.modelUnavailable'));
    return await withTaskPages(task, run,
      text => sessionManager.tabReferenceBudget(sessionId, run.model, text),
      async (text, attachments) => {
        await sessionStore.create(fields);
        sessionCreated = true;
        if ((await taskDb.runs.get(run.id))?.status !== 'running') throw new Error(t('chat.scheduledTasks.interrupted'));
        const accepted = await sessionManager.prompt(sessionId, text, attachments, { model: run.model, thinkingLevel: fields.thinkingLevel, approvalPolicy: run.approvalPolicy },
          task.slashPrompts, undefined, task.selectedSkills, undefined, task.composerDisplay, undefined,
          { includeBrowserContext: false, requireExistingSession: true });
        if (!accepted) throw new Error(t('chat.scheduledTasks.noAnswer'));
        return runResult(sessionManager.getSessionState(sessionId)?.messages ?? []);
      },
    );
  } catch (error) {
    const existing = sessionCreated ? await sessionStore.open(sessionId) : undefined;
    if (!existing?.record.messages.length) {
      // 准备失败时保留原始输入。只补空会话，不覆盖 Agent 已经持久化的消息。
      const attachments = task.attachments ?? [];
      const original = [
        buildTextPrefix(attachments),
        ...(task.slashPrompts ?? []).map(buildSlashPromptBlock),
        buildSelectedSkillNamesBlock(task.selectedSkills ?? []),
        wrapUserRequest(task.instruction),
      ].filter(Boolean).join('\n\n');
      const message: UserMessage = {
        role: 'user',
        content: [
          { type: 'text', text: wrapComposerDisplay(task.composerDisplay) + original },
          ...extractImages(attachments),
        ],
        timestamp: run.startedAt,
      };
      if (existing) await appendSessionMessage(existing.tree, message);
      else await sessionStore.createWithMessages(fields, [message]);
    }
    throw error;
  } finally {
    activity.end();
  }
}

export function registerAutomaticTasks() {
  const locks = new Map<string,Promise<void>>();
  function syncAlarm(id:string) {
    const update = (locks.get(id) ?? Promise.resolve()).catch(()=>{}).then(async()=>{
      const task = await taskDb.tasks.get(id);
      const name = alarmPrefix+id;
      if (!task?.enabled || task.nextAt===undefined) { await chrome.alarms.clear(name); return; }
      const alarm = await chrome.alarms.get(name);
      if (alarm?.scheduledTime!==task.nextAt) await chrome.alarms.create(name,{when:task.nextAt});
    });
    locks.set(id,update);
    void update.finally(()=>{ if(locks.get(id)===update) locks.delete(id); }).catch(()=>{});
    return update;
  }
  const scheduler = new TaskScheduler(executeTask, syncAlarm);
  const retryAlarmName = 'cebian:task-resync';
  async function rebuildAlarms(includeRemoved = false) {
    const ids = new Set(await taskDb.tasks.toCollection().primaryKeys());
    if (includeRemoved) {
      for (const alarm of await chrome.alarms.getAll()) {
        if (alarm.name.startsWith(alarmPrefix)) ids.add(alarm.name.slice(alarmPrefix.length));
      }
    }
    let retry = false;
    for (const id of ids) {
      try { await syncAlarm(id); }
      catch (error) { retry = true; console.warn('[automatic-tasks] alarm unavailable', id, error); }
    }
    if (retry) await chrome.alarms.create(retryAlarmName, {delayInMinutes: 1}).catch(console.error);
  }

  const recoveredApprovals = registerTaskApprovals();
  const ready = (async()=>{
    await initI18n();
    await migrateOnceTasks();
    await recoveredApprovals;
    await taskDb.runs.where('status').equals('running').modify({
      status:'interrupted',endedAt:Date.now(),unread:true,permission:undefined,result:t('chat.scheduledTasks.interrupted'),
    });
    await rebuildAlarms();
  })();
  void ready.catch(console.error);
  chrome.alarms.onAlarm.addListener(alarm=>{
    if (alarm.name === retryAlarmName) void ready.then(() => rebuildAlarms(true)).catch(console.error);
    if (alarm.name.startsWith(alarmPrefix)) {
      void ready.then(() => withTaskBackupLock('shared', () => scheduler.due(alarm.name.slice(alarmPrefix.length)))).catch(console.error);
    }
  });
  // 导航、离页和关闭按浏览器投递顺序入库，避免较慢的 tabs.get 反转两次进出事件。
  let navigation = ready;
  function enqueueNavigation(work: () => Promise<unknown>) {
    navigation = navigation.then(() => ready).then(() => withTaskBackupLock('shared', work)).then(() => {}, error => console.error(error));
  }
  function navigate(event:{frameId:number;tabId:number;url:string;transitionType?:string}) {
    if (event.frameId!==0 || event.tabId<0) return;
    enqueueNavigation(async () => {
      const tab = await chrome.tabs.get(event.tabId).catch(()=>undefined);
      if(tab && !tab.incognito) await scheduler.navigate(event.tabId,event.url,event.transitionType==='reload');
    });
  }
  chrome.webNavigation.onCommitted.addListener(navigate);
  chrome.webNavigation.onHistoryStateUpdated.addListener(navigate);
  chrome.tabs.onRemoved.addListener(id => enqueueNavigation(() => taskDb.navigation.delete(id)));
  chrome.runtime.onStartup.addListener(() => enqueueNavigation(() => taskDb.navigation.clear()));

  async function action(msg:TaskAction) {
    await ready;
    switch (msg.action) {
      case 'save': return scheduler.save(msg.input,msg.id,msg.confirmationId);
      case 'toggle': return scheduler.toggle(msg.id,msg.enabled);
      case 'delete': return scheduler.remove(msg.id);
      case 'read': return taskDb.runs.update(msg.id,{unread:false});
      case 'stop': return handleRunControl('stop',msg.id);
      case 'approve': case 'deny': return handleRunControl(msg.action,msg.id,msg.requestId);
      case 'run': case 'rerun': {
        const run = msg.action==='rerun' ? await taskDb.runs.get(msg.id) : undefined;
        const taskId = run?.taskId ?? msg.id;
        const task = await taskDb.tasks.get(taskId);
        if (task?.schedule.kind!=='url') return scheduler.manual(taskId);
        const tab = msg.tabId===undefined
          ? (await chrome.tabs.query({active:true,lastFocusedWindow:true}))[0]
          : await chrome.tabs.get(msg.tabId);
        return scheduler.manual(taskId,tab?.id!==undefined && tab.url && !tab.incognito ? {tabId:tab.id,url:tab.url}:undefined);
      }
    }
  }
  chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
    if (msg?.kind === TASK_BACKUP_RESYNC && isExtensionPageSender(sender)) {
      void ready.then(() => rebuildAlarms(true)).then(
        () => reply({ ok: true }),
        error => reply({ ok: false, error: String(error) }),
      );
      return true;
    }
    if(msg?.kind!=='cebian:task-action' || !isExtensionPageSender(sender)) return;
    void withTaskBackupLock('shared', () => action(msg)).then(
      id => reply({ ok: true, id }),
      error => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
    return true;
  });
}
