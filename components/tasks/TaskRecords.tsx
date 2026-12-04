import { composerPreview } from '@/lib/agent/composer-preview';
import { useEffect, useMemo, useRef, useState } from 'react';
import { liveQuery } from 'dexie';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useTaskList, useTaskRuns } from '@/hooks/useTasks';
import { loadHistoryConversation } from '@/lib/agent/history-reference';
import { extractComposerDisplay, extractUserText, findToolResult, getAssistantText, getToolCalls } from '@/lib/agent/message-helpers';
import { describePermission } from '@/lib/agent/tool-permissions';
import { getDisplayLanguage, t } from '@/lib/i18n';
import { manualTabs } from './manual-tabs';
import { taskAction, type RunStatus, type Task, type TaskAction, type TaskRun } from '@/lib/tasks/types';

import { groupTaskRuns, type Filters } from './task-record-groups';

let savedFilters: Filters = { group: 'day', task: '', status: '' };
const colors: Record<RunStatus, string> = {
  running: 'bg-blue-500', waiting: 'bg-amber-500', success: 'bg-emerald-500', failed: 'bg-destructive',
  stopped: 'bg-muted-foreground', timeout: 'bg-destructive', interrupted: 'bg-orange-500', skipped: 'bg-muted-foreground',
};
export function taskRunStatusLabel(status: RunStatus) {
  return (status === 'running' || status === 'success' || status === 'failed') ? t(`chat.scheduledTasks.${status}`) : t(`chat.taskRecords.${status}`);
}
function active(run: TaskRun) { return run.status === 'running' || run.status === 'waiting'; }
function duration(run: TaskRun, now: number, locale: string) {
  if (run.endedAt == null && !active(run)) return '—';
  const seconds = Math.max(0, Math.floor(((run.endedAt ?? now) - run.startedAt) / 1000));
  const unit = (value: number, unit: string) => value.toLocaleString(locale, { style: 'unit', unit, unitDisplay: 'short' });
  return seconds < 60 ? unit(seconds, 'second') : unit(Math.floor(seconds / 60), 'minute') + ' ' + unit(seconds % 60, 'second');
}

function useRunClock(ticking: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}

function RunDuration({ run, locale }: { run: TaskRun; locale: string }) {
  return duration(run, useRunClock(active(run)), locale);
}

type Conversation = Awaited<ReturnType<typeof loadHistoryConversation>>;
function useRunConversation(id: string | undefined) {
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!id) return;
    const sub = liveQuery(() => loadHistoryConversation(id)).subscribe({
      next: setConversation,
      error: () => setFailed(true),
    });
    return () => sub.unsubscribe();
  }, [id]);
  return { conversation, failed };
}

function RunSteps({ run, conversation, failed }: { run: TaskRun; conversation: Conversation | null; failed: boolean }) {
  const messages = conversation?.messages;
  const steps = [];
  for (const msg of messages ?? []) {
    if (msg.role === 'user') steps.push([t('chat.scheduledTasks.instruction'), composerPreview(extractUserText(msg), extractComposerDisplay(msg))]);
    if (msg.role === 'permissionRequest') {
      const decision = msg.decision === 'pending' ? (active(run) ? taskRunStatusLabel('waiting') : t('chat.taskRecords.unfinished'))
        : msg.decision === 'dismissed' ? t('chat.permission.cancelled') : t(msg.decision === 'denied' ? 'chat.taskRecords.denied' : 'chat.taskRecords.approved');
      steps.push([msg.title, decision]);
    }
    if (msg.role === 'assistant') {
      for (const call of getToolCalls(msg)) {
        const result = findToolResult(messages ?? [], call.id);
        const state = result ? taskRunStatusLabel(result.isError ? 'failed' : 'success')
          : run.permission?.toolCallId === call.id ? taskRunStatusLabel('waiting')
          : active(run) ? taskRunStatusLabel('running') : t('chat.taskRecords.unfinished');
        steps.push([call.name, state]);
      }
      const reply = getAssistantText(msg);
      if (reply) steps.push([t('chat.taskRecords.reply'), reply]);
    }
  }
  return <section>
    <h3 className="mb-2 font-medium">{t('chat.taskRecords.steps')}</h3>
    {failed || !steps.length ? <p className="text-muted-foreground">{failed ? t('chat.taskRecords.stepsUnavailable') : conversation !== null ? t('chat.taskRecords.noSteps') : t('common.loading')}</p>
      : <ol className="list-decimal space-y-1 pl-5">{steps.map(([title, value], index) =>
        <li key={index}><span className="font-medium">{title}</span><div className="line-clamp-3 text-muted-foreground">{value}</div></li>)}</ol>}
  </section>;
}

function RunDetails({ run, task, canRerun, onOpenSession, onClose }: {
  run: TaskRun; task?: Task; canRerun: boolean; onOpenSession: (id: string) => void; onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const now = useRunClock(active(run));
  const { conversation, failed } = useRunConversation(run.sessionId);
  const [tabs, setTabs] = useState<chrome.tabs.Tab[]>();
  const sessionId = conversation && run.sessionId;
  useEffect(() => {
    if (run.unread) void taskAction({ action: 'read', id: run.id }).catch(error => toast.error(String(error)));
  }, [run.id, run.unread]);
  async function act(action: TaskAction) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      if (action.action === 'rerun' && task?.schedule.kind === 'url' && action.tabId === undefined) {
        const { currentId, choices } = await manualTabs(task.schedule);
        if (currentId === undefined) { setTabs(choices); return; }
        action = { ...action, tabId: currentId };
      }
      await taskAction(action);
      if (action.action === 'rerun') onClose();
    } catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
    finally { pending.current = false; setBusy(false); }
  }
  const locale = getDisplayLanguage();
  const fields = [
    [t('chat.taskRecords.status'), taskRunStatusLabel(run.status)], [t('chat.taskRecords.trigger'), t(`chat.taskRecords.${run.trigger}`)],
    [t('chat.taskRecords.started'), new Date(run.startedAt).toLocaleString(locale)],
    [t('chat.taskRecords.ended'), run.endedAt == null ? '—' : new Date(run.endedAt).toLocaleString(locale)],
    [t('chat.taskRecords.duration'), duration(run, now, locale)], [t('chat.taskRecords.model'), run.model.provider + ' / ' + run.model.modelId],
    [t('chat.taskRecords.policy'), t(`chat.approval.${run.approvalPolicy}`)],
  ];
  if (run.pageUrl) fields.push([t('chat.taskRecords.page'), run.pageUrl]);
  const permission = run.status === 'waiting' ? run.permission : undefined;
  const request = permission && conversation?.messages.findLast(msg => msg.role === 'permissionRequest'
    && msg.toolCallId === permission.toolCallId && msg.requestId === permission.requestId);
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent aria-describedby={undefined} className="max-h-[90dvh] min-w-0 grid-cols-[minmax(0,1fr)] max-w-[min(32rem,calc(100%-2rem))] overflow-y-auto break-words text-sm">
      <DialogHeader><DialogTitle className="pr-5 text-left">{run.name}</DialogTitle></DialogHeader>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">{fields.map(([key, value]) =>
        <div key={key} className="contents"><dt className="text-muted-foreground">{key}</dt><dd className="[overflow-wrap:anywhere]">{value}</dd></div>)}</dl>
      {run.result && <section><h3 className="font-medium">{t('chat.tool.result')}</h3><p className="whitespace-pre-wrap">{run.result}</p></section>}
      {run.sessionId && <RunSteps run={run} conversation={conversation} failed={failed} />}
      {permission && <section className="space-y-2 rounded-md border p-3">
        <p className="font-medium">{permission.title}</p>
        {request?.role === 'permissionRequest' && <>
          {!!request.permissions.length && <ul className="list-disc pl-4">
            {request.permissions.map(value => <li key={value}>{describePermission(value)}</li>)}
          </ul>}
          {request.sourceCode && <pre className="max-h-48 overflow-auto rounded-md bg-muted p-2 text-xs"><code>{request.sourceCode}</code></pre>}
        </>}
        <div className="flex flex-wrap gap-2">{(['approve', 'deny'] as const).map(action =>
          <Button key={action} size="sm" variant={action === 'approve' ? 'default' : 'outline'} disabled={busy || now >= permission.deadline ||
              (action === 'approve' && (request?.role !== 'permissionRequest' || request.decision !== 'pending'))}
            onClick={() => act({ action, id: run.id, requestId: permission.requestId })}>
            {t(action === 'approve' ? 'chat.permission.allowOnce' : 'chat.permission.deny')}
          </Button>)}</div>
      </section>}
      {tabs && <section className="grid gap-1">
        <h3 className="font-medium">{t('chat.taskManager.chooseTab')}</h3>
        {!tabs.length && <p className="text-muted-foreground">{t('chat.taskManager.noTabs')}</p>}
        {tabs.map(tab => <Button key={tab.id} variant="outline" disabled={busy} className="block h-auto truncate text-left" title={tab.url}
          onClick={() => act({ action: 'rerun', id: run.id, tabId: tab.id })}>{tab.title || tab.url}</Button>)}
        <Button size="sm" variant="ghost" onClick={() => setTabs(undefined)}>{t('common.cancel')}</Button>
      </section>}
      <div className="flex flex-wrap gap-2">
        {sessionId && <Button size="sm" onClick={() => onOpenSession(sessionId)}>{t('chat.taskRecords.open')}</Button>}
        {(active(run) || task) && <Button size="sm" variant="outline" disabled={busy || !active(run) && !canRerun} onClick={() => act({ action: active(run) ? 'stop' : 'rerun', id: run.id })}>
          {active(run) ? t('chat.composer.stop') : t('chat.taskRecords.rerun')}
        </Button>}
      </div>
    </DialogContent>
  </Dialog>;
}

export function TaskRecords({ onOpenSession }: { onOpenSession: (id: string) => void }) {
  const runs = useTaskRuns();
  const tasks = useTaskList();
  const [filters, setFilters] = useState(savedFilters);
  const [selected, setSelected] = useState<string>();
  function filter(change: Partial<Filters>) {
    savedFilters = { ...filters, ...change };
    setFilters(savedFilters);
  }
  const names = useMemo(() => {
    const names = new Map(tasks.map(task => [task.id, task.name]));
    for (const run of runs) if (!names.has(run.taskId)) names.set(run.taskId, run.name);
    return names;
  }, [tasks, runs]);
  const groups = useMemo(() => groupTaskRuns(runs, filters), [runs, filters]);
  const detail = runs.find(run => run.id === selected);
  const locale = getDisplayLanguage();
  const selectClass = 'h-8 w-full min-w-0 truncate rounded-md border border-input bg-background px-2 text-xs focus-visible:ring-2 focus-visible:ring-ring';
  return <div className="grid min-w-0 gap-4 text-sm">
    <div className="flex gap-1">{(['day', 'week', 'month'] as const).map(group =>
      <Button key={group} size="sm" variant={filters.group === group ? 'secondary' : 'ghost'} aria-pressed={filters.group === group}
        onClick={() => filter({ group })}>{t(`chat.taskRecords.${group}`)}</Button>)}</div>
    <div className="grid grid-cols-2 gap-2">
      <select className={selectClass} aria-label={t('chat.taskRecords.allTasks')} value={filters.task} onChange={e => filter({ task: e.target.value })}>
        <option value="">{t('chat.taskRecords.allTasks')}</option>{Array.from(names, ([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
      <select className={selectClass} aria-label={t('chat.taskRecords.allStatuses')} value={filters.status} onChange={e => filter({ status: e.target.value })}>
        <option value="">{t('chat.taskRecords.allStatuses')}</option>{(Object.keys(colors) as RunStatus[]).map(status =>
          <option key={status} value={status}>{taskRunStatusLabel(status)}</option>)}
      </select>
    </div>
    {!groups.size && <p role="status" className="py-8 text-center text-muted-foreground">{t('chat.taskRecords.empty')}</p>}
    {Array.from(groups, ([date, rows]) => <section key={date}>
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">{new Date(date).toLocaleDateString(locale, {
        year: 'numeric', month: 'long', day: filters.group === 'month' ? undefined : 'numeric',
      })}</h3>
      <ul className="ml-1 border-l">{rows.map(run => <li key={run.id} className="relative">
        <span aria-hidden className={`absolute -left-1 top-4 size-2 rounded-full ${colors[run.status]}`} />
        <button type="button" onClick={() => setSelected(run.id)} className="w-full min-w-0 rounded-md py-2 pl-4 pr-1 text-left hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
          <span className="block truncate font-medium">{run.name}</span>
          <span className="block text-xs text-muted-foreground">{new Date(run.startedAt).toLocaleString(locale, {month:'numeric', day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'})} · <RunDuration run={run} locale={locale} /> · {t(`chat.taskRecords.${run.trigger}`)}</span>
          <span className="text-xs">{taskRunStatusLabel(run.status)}{run.unread && ' · ' + t('chat.taskRecords.unread')}</span>
          {run.result && !active(run) && run.status !== 'success' && <span className="block break-words text-xs text-muted-foreground">{run.result}</span>}
        </button>
      </li>)}</ul>
    </section>)}
    {detail && <RunDetails key={detail.id} run={detail} task={tasks.find(task => task.id === detail.taskId)}
      canRerun={!runs.some(run => run.taskId === detail.taskId && active(run))} onClose={() => setSelected(undefined)}
      onOpenSession={id => { setSelected(undefined); onOpenSession(id); }} />}
  </div>;
}
