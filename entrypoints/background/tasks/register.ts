import { browser } from 'wxt/browser';
import { isExtensionPageSender } from '@/lib/ipc/sender';
import { createOnceMessage } from '@/lib/tasks/once';
import { getAssistantText } from '@/lib/agent/message-helpers';
import { initI18n, t } from '@/lib/i18n';
import { sessionManager } from '../chat/session-manager';
import { alarmPrefix, createOnceScheduler } from './once';

export function registerOnceTasks() {
  const scheduler = createOnceScheduler(async task => {
    await initI18n();
    const accepted = await sessionManager.prompt(task.sessionId, task.instruction, [], {
      model: task.model, approvalPolicy: 'ask',
    });
    const answer = sessionManager.getSessionState(task.sessionId)?.messages.at(-1);
    if (!accepted || answer?.role !== 'assistant') throw new Error(t('chat.scheduledTasks.noAnswer'));
    if (answer.stopReason === 'error' || answer.stopReason === 'aborted') {
      throw new Error(answer.errorMessage || t('chat.scheduledTasks.noAnswer'));
    }
    const text = getAssistantText(answer);
    if (!text.trim()) throw new Error(t('chat.scheduledTasks.noAnswer'));
    return text;
  });
  void scheduler.restore().catch(console.error);
  browser.alarms.onAlarm.addListener(alarm => {
    if (alarm.name.startsWith(alarmPrefix)) {
      void scheduler.fire(alarm.name.slice(alarmPrefix.length), Date.now()).catch(console.error);
    }
  });
  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg?.kind !== createOnceMessage || !isExtensionPageSender(sender)) return;
    void scheduler.create(msg.input).then(() => reply({ ok: true }), error => reply({ error: String(error) }));
    return true;
  });
}
