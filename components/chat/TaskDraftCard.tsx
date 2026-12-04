import { useEffect, useState } from 'react';
import { liveQuery } from 'dexie';
import { taskDb } from '@/lib/persistence/task-db';
import { Button } from '@/components/ui/button';
import { getDisplayLanguage, t } from '@/lib/i18n';
import type { TaskSchedule } from '@/lib/tasks/types';
import type { TaskDraft } from '@/lib/tools/draft-task';
import { TOOL_DRAFT_TASK } from '@/lib/tools/names';
import { uiToolRegistry, type InteractiveToolComponentProps } from '@/lib/tools/ui-registry';

function dateLabel(at: number, zone: string) {
  return new Date(at).toLocaleString(getDisplayLanguage() || undefined, { timeZone: zone });
}

function ruleLabel(rule: TaskSchedule) {
  if (rule.kind === 'url') return t(`chat.taskDraft.${rule.match}`, [rule.url]);
  if (rule.kind === 'once') return dateLabel(rule.when, rule.zone) + ' · ' + rule.zone;
  if (rule.kind === 'interval') return t('chat.taskDraft.interval', [String(rule.minutes)]) + ' · ' + rule.zone;
  return rule.expression + ' · ' + rule.zone;
}

function TaskDraftCard({ toolResult }: InteractiveToolComponentProps) {
  const [dismissed, setDismissed] = useState(false);
  const draft = toolResult?.details as TaskDraft | undefined;
  const id = draft?.confirmationId;
  const [confirmedId, setConfirmedId] = useState<string>();
  useEffect(() => {
    if (!id) return;
    const subscription = liveQuery(() => taskDb.confirmations.get(id)).subscribe({
      next: row => setConfirmedId(row?.id),
      error: error => console.error('[task-draft]', error),
    });
    return () => subscription.unsubscribe();
  }, [id]);
  if (toolResult?.isError) {
    return <p role="alert" className="text-sm text-destructive">{toolResult.content.map(b => b.type === 'text' ? b.text : '').join(' ')}</p>;
  }
  if (!draft?.input || !draft.confirmationId) return null;
  if (confirmedId === draft.confirmationId) return <p className="text-xs text-muted-foreground">{t('chat.taskDraft.confirmed')}</p>;
  if (dismissed) return <p className="text-xs text-muted-foreground">{t('chat.taskDraft.dismissed')}</p>;
  // 历史草稿可能带有模型建议的审批档位。用户打开表单时仍应自行选择。
  const input = { ...draft.input, approvalPolicy: 'ask' as const };
  const { nextAt } = draft;
  const { schedule, model } = input;
  const missing = t('chat.taskDraft.missing');
  const fields = [
    [t('chat.scheduledTasks.name'), input.name || missing],
    [t('chat.scheduledTasks.instruction'), input.instruction || missing],
    [t('chat.taskDraft.rule'), schedule ? ruleLabel(schedule) : draft.scheduleHint ? t(`chat.taskManager.${draft.scheduleHint.kind}`) + ' · ' + missing : missing],
    [t('chat.taskDraft.page'), input.targetUrl ?? t('chat.taskDraft.noPage')],
    [t('chat.taskDraft.model'), model ? model.provider + ' / ' + model.modelId : missing],
    [t('chat.taskDraft.approval'), t(`chat.approval.${input.approvalPolicy ?? 'ask'}`)],
  ];
  if (nextAt && schedule && schedule.kind !== 'url') fields.push([t('chat.taskDraft.next'), dateLabel(nextAt, schedule.zone)]);
  return (
    <section className="min-w-0 space-y-3 rounded-lg border bg-card p-3 text-sm">
      <h3 className="font-medium">{t('chat.taskDraft.title')}</h3>
      <dl className="space-y-2">{fields.map(([label, value]) => (
        <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="whitespace-pre-wrap break-words">{value}</dd>
        </div>
      ))}</dl>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => window.dispatchEvent(new CustomEvent('cebian:task-draft', { detail: { ...draft, input } }))}>
          {t('chat.taskDraft.review')}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => setDismissed(true)}>{t('common.cancel')}</Button>
      </div>
    </section>
  );
}

uiToolRegistry.register({ name: TOOL_DRAFT_TASK, Component: TaskDraftCard });
