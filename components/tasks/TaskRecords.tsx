import { composerPreview } from '@/lib/agent/composer-preview';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, MessageSquare, Play } from 'lucide-react';
import { liveQuery } from 'dexie';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useStorageItem } from '@/hooks/useStorageItem';
import { customProviders, providerCredentials } from '@/lib/persistence/storage';
import { resolveModel } from '@/lib/providers/resolve-model';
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
  running: 'text-primary', waiting: 'text-primary', success: 'text-success', failed: 'text-destructive',
  stopped: 'text-muted-foreground', timeout: 'text-destructive', interrupted: 'text-orange-500', skipped: 'text-muted-foreground',
};
export function taskRunStatusLabel(status: RunStatus) {
  return (status === 'running' || status === 'success' || status === 'failed') ? t(`chat.scheduledTasks.${status}`) : t(`chat.taskRecords.${status}`);
}
function RunStatusLabel({ status, dot = true }: { status: RunStatus; dot?: boolean }) {
  return <span className={`inline-flex items-center gap-1.5 whitespace-nowrap text-xs ${colors[status]}`}>
    {dot && <span aria-hidden className="size-[7px] rounded-full bg-current" />}{taskRunStatusLabel(status)}
  </span>;
}

function useRunModelName(model: TaskRun['model']) {
  const [providers] = useStorageItem(customProviders, []);
  const [credentials] = useStorageItem(providerCredentials, {});
  return useMemo(() => resolveModel(model, credentials, providers)?.name || model.modelId, [model, credentials, providers]);
}

export function TaskTranscriptHeader({ run, onBack }: { run: TaskRun; onBack: () => void }) {
  const modelName = useRunModelName(run.model);
  return <header className="mx-5 shrink-0 border-b pt-4 pb-[13px]">
    <Button size="sm" variant="ghost" className="pl-0" onClick={onBack}><ChevronLeft />{t('chat.scheduledTasks.backRecords')}</Button>
    <h1 className="mt-3.5 text-[26px] leading-tight font-semibold tracking-tight [overflow-wrap:anywhere]">{run.name}</h1>
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <time>{new Date(run.startedAt).toLocaleString(getDisplayLanguage())}</time>
      <span>{t(`chat.taskRecords.${run.trigger}`)}</span><span className="[overflow-wrap:anywhere]">{modelName}</span>
      <RunStatusLabel status={run.status} />
    </div>
  </header>;
}

function groupLabel(timestamp: number, group: Filters['group'], locale: string) {
  const start = new Date(timestamp);
  if (group === 'month') return start.toLocaleDateString(locale, { year: 'numeric', month: 'long' });
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const week = group === 'week';
  if (week) today.setDate(today.getDate() - (today.getDay() + 6) % 7);
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  if (+start === +today) return relative.format(0, group);
  today.setDate(today.getDate() - (week ? 7 : 1));
  if (+start === +today) return relative.format(-1, group);
  const format = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric',
    year: start.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
  if (!week) return format.format(start);
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  return format.formatRange(start, end);
}

function active(run: TaskRun) { return run.status === 'running' || run.status === 'waiting'; }
function duration(run: TaskRun, now: number, locale: string) {
  if (run.status === 'waiting') return t('chat.taskRecords.waitingDuration');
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
  return duration(run, useRunClock(run.status === 'running'), locale);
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
  const steps: { title: string; detail?: string; status?: string; tone?: RunStatus }[] = [];
  let sawInstruction = false;
  for (const msg of messages ?? []) {
    if (msg.role === 'user') {
      if (sawInstruction) break;
      sawInstruction = true;
      steps.push({ title: t('chat.scheduledTasks.instruction'), detail: composerPreview(extractUserText(msg), extractComposerDisplay(msg)) });
    }
    if (msg.role === 'permissionRequest') {
      const decision = msg.decision === 'pending' ? (active(run) ? taskRunStatusLabel('waiting') : t('chat.taskRecords.unfinished'))
        : msg.decision === 'dismissed' ? t('chat.permission.cancelled') : t(msg.decision === 'denied' ? 'chat.taskRecords.denied' : 'chat.taskRecords.approved');
      steps.push({ title: msg.title, status: decision, tone: msg.decision === 'pending' && active(run) ? 'waiting' : undefined });
    }
    if (msg.role === 'assistant') {
      for (const call of getToolCalls(msg)) {
        const result = findToolResult(messages ?? [], call.id);
        const tone = result ? (result.isError ? 'failed' : 'success')
          : run.permission?.toolCallId === call.id ? 'waiting' : active(run) ? 'running' : undefined;
        steps.push({ title: call.name, detail: result?.content.find(part => part.type === 'text')?.text,
          status: tone ? taskRunStatusLabel(tone) : t('chat.taskRecords.unfinished'), tone });
      }
      const reply = getAssistantText(msg);
      if (reply) steps.push({ title: t('chat.taskRecords.reply'), detail: reply });
    }
  }
  return <section>
    <h3 className="mb-2 font-medium">{t('chat.taskRecords.steps')}</h3>
    {failed || !steps.length ? <p className="text-muted-foreground">{failed ? t('chat.taskRecords.stepsUnavailable') : conversation !== null ? t('chat.taskRecords.noSteps') : t('common.loading')}</p>
      : <ol className="mt-1 divide-y">{steps.map(({ title, detail, status, tone }, index) =>
        <li key={index} className="flex items-baseline justify-between gap-2 py-[5px]"><div className="min-w-0"><strong className="font-semibold">{title}</strong>{detail && <p className="line-clamp-3 text-xs text-muted-foreground">{detail}</p>}</div>{status && <span className={`shrink-0 text-xs ${tone ? colors[tone] : 'text-muted-foreground'}`}>{status}</span>}</li>)}</ol>}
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
  const modelName = useRunModelName(run.model);
  const fields = [
    [t('chat.taskRecords.trigger'), t(`chat.taskRecords.${run.trigger}`)],
    [t('chat.taskRecords.started'), new Date(run.startedAt).toLocaleString(locale)],
    [t('chat.taskRecords.ended'), run.endedAt == null ? '—' : new Date(run.endedAt).toLocaleString(locale)],
    [t('chat.taskRecords.duration'), duration(run, now, locale)], [t('chat.taskRecords.model'), modelName],
    [t('chat.taskRecords.policy'), t(`chat.approval.${run.approvalPolicy}`)],
  ];
  if (run.pageUrl) fields.push([t('chat.taskRecords.page'), run.pageUrl]);
  const permission = run.status === 'waiting' ? run.permission : undefined;
  const request = permission && conversation?.messages.findLast(msg => msg.role === 'permissionRequest'
    && msg.toolCallId === permission.toolCallId && msg.requestId === permission.requestId);
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent aria-describedby={undefined} className="flex max-h-[calc(100dvh-24px)] w-[calc(100%-24px)] max-w-[590px] flex-col gap-0 overflow-hidden rounded-xl bg-card p-0 text-sm">
      <DialogHeader className="shrink-0 border-b px-[15px] py-3">
        <DialogTitle className="pr-6 text-left text-base">{t('chat.taskRecords.details')}</DialogTitle>
      </DialogHeader>
      <div className="grid min-h-0 gap-3.5 overflow-y-auto overscroll-contain p-4 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-baseline justify-between gap-2"><h2 className="text-base font-semibold">{run.name}</h2><RunStatusLabel status={run.status} /></div>
        <dl className="grid grid-cols-[82px_minmax(0,1fr)] gap-x-2.5 gap-y-[7px] border-y py-3 text-[13px]">{fields.map(([key, value]) =>
          <div key={key} className="contents"><dt className="text-muted-foreground">{key}</dt><dd>{value}</dd></div>)}</dl>
        {run.result && <section className="rounded-lg bg-muted px-[11px] py-2.5"><h3 className="font-semibold">{t(run.status === 'failed' ? 'chat.taskRecords.failureReason' : 'chat.taskRecords.summary')}</h3><p className="mt-1 whitespace-pre-wrap">{run.result}</p></section>}
        {permission && <section className="space-y-2 rounded-lg bg-muted px-[11px] py-2.5">
          <h3 className="font-semibold">{t('chat.taskRecords.pendingAction')}</h3><p>{permission.title}</p>
          {request?.role === 'permissionRequest' && <>
            {!!request.permissions.length && <ul className="list-disc pl-4">
              {request.permissions.map(value => <li key={value}>{describePermission(value)}</li>)}
            </ul>}
            {request.sourceCode && <pre className="max-h-48 overflow-auto rounded-md bg-muted p-2 text-xs"><code>{request.sourceCode}</code></pre>}
          </>}
        </section>}
        {run.sessionId && <RunSteps run={run} conversation={conversation} failed={failed} />}
        {tabs && <section className="grid gap-1">
          <h3 className="font-medium">{t('chat.taskManager.chooseTab')}</h3>
          {!tabs.length && <p className="text-muted-foreground">{t('chat.taskManager.noTabs')}</p>}
          {tabs.map(tab => <Button key={tab.id} variant="outline" disabled={busy} className="block h-auto truncate text-left" title={tab.url}
            onClick={() => act({ action: 'rerun', id: run.id, tabId: tab.id })}>{tab.title || tab.url}</Button>)}
          <Button size="sm" variant="ghost" onClick={() => setTabs(undefined)}>{t('common.cancel')}</Button>
        </section>}
      </div>
      <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t px-[15px] py-3">
        {permission && (['deny', 'approve'] as const).map(action =>
          <Button key={action} size="sm" variant="outline" disabled={busy || now >= permission.deadline ||
              (action === 'approve' && (request?.role !== 'permissionRequest' || request.decision !== 'pending'))}
            onClick={() => act({ action, id: run.id, requestId: permission.requestId })}>
            {t(action === 'approve' ? 'chat.permission.allowOnce' : 'chat.permission.deny')}
          </Button>)}
        {(active(run) || task) && <Button size="sm" variant="outline" disabled={busy || !active(run) && !canRerun} onClick={() => act({ action: active(run) ? 'stop' : 'rerun', id: run.id })}>
          {!active(run) && <Play />}{active(run) ? t('chat.composer.stop') : t('chat.taskRecords.rerun')}
        </Button>}
        {sessionId && <Button size="sm" className="bg-foreground text-background hover:bg-foreground/85" onClick={() => onOpenSession(sessionId)}><MessageSquare />{t('chat.taskRecords.open')}</Button>}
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
  const selectClass = 'min-h-[36px] w-full min-w-0 truncate rounded-[8px] border border-border bg-card px-[10px] py-[6px] text-[length:calc(14px*var(--chat-text-scale,1))] leading-[1.5] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';
  return <div className="grid min-w-0 gap-4 text-sm">
    <div className="flex flex-wrap items-center justify-end gap-2 max-[410px]:justify-start">
      <div className="flex gap-0.5 rounded-[9px] bg-muted p-[3px]">{(['day', 'week', 'month'] as const).map(group =>
        <Button key={group} size="sm" variant="ghost" className="h-[29px] border border-transparent px-[9px] text-muted-foreground aria-pressed:border-border aria-pressed:bg-card aria-pressed:font-semibold aria-pressed:text-foreground aria-pressed:shadow-sm" aria-pressed={filters.group === group}
          onClick={() => filter({ group })}>{t(`chat.taskRecords.${group}`)}</Button>)}</div>
      <div className="grid w-full max-w-[296px] grid-cols-2 gap-2">
        <select className={selectClass} aria-label={t('chat.taskRecords.allTasks')} value={filters.task} onChange={e => filter({ task: e.target.value })}>
          <option value="">{t('chat.taskRecords.allTasks')}</option>{Array.from(names, ([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <select className={selectClass} aria-label={t('chat.taskRecords.allStatuses')} value={filters.status} onChange={e => filter({ status: e.target.value })}>
          <option value="">{t('chat.taskRecords.allStatuses')}</option>{(Object.keys(colors) as RunStatus[]).map(status =>
            <option key={status} value={status}>{taskRunStatusLabel(status)}</option>)}
        </select>
      </div>
    </div>
    {!groups.size && <p role="status" className="rounded-lg border border-dashed p-6 text-center text-muted-foreground">{t('chat.taskRecords.empty')}</p>}
    {Array.from(groups, ([date, rows]) => <section key={date}>
      <h3 className="relative mb-[5px] pl-[23px] text-base font-semibold before:absolute before:top-2 before:left-[3px] before:size-2 before:rounded-full before:bg-muted-foreground">{groupLabel(date, filters.group, locale)}</h3>
      <ul className="ml-[7px] border-l pt-0.5 pl-[15px]">{rows.map(run => <li key={run.id} className="relative">
        <span aria-hidden className={`absolute top-5 -left-5 size-2 rounded-full bg-current ring-[3px] ring-background ${colors[run.status]}`} />
        <button type="button" onClick={() => setSelected(run.id)} className="flex min-h-[60px] w-full items-center justify-between gap-2 rounded-md px-2.5 py-[9px] text-left hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
          <span className="min-w-0">
            <strong className="block font-semibold [overflow-wrap:anywhere]">{run.name}</strong>
            <span className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <time>{new Date(run.startedAt).toLocaleString(locale, { month: filters.group === 'day' ? undefined : 'short', day: filters.group === 'day' ? undefined : 'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit' })}</time>
              <span><RunDuration run={run} locale={locale} /></span><span>{t(`chat.taskRecords.${run.trigger}`)}</span>
              <RunStatusLabel status={run.status} dot={false} />{run.unread && <span>{t('chat.taskRecords.unread')}</span>}
            </span>
            {run.result && !active(run) && run.status !== 'success' && <span className="mt-[3px] block text-xs text-destructive [overflow-wrap:anywhere]">{run.result}</span>}
          </span>
          <span className="inline-flex shrink-0 items-center gap-[3px] text-xs text-muted-foreground">{t(run.status === 'waiting' ? 'chat.taskRecords.review' : 'chat.taskRecords.view')}<ChevronRight className="size-[13px]" /></span>
        </button>
      </li>)}</ul>
    </section>)}
    {detail && <RunDetails key={detail.id} run={detail} task={tasks.find(task => task.id === detail.taskId)}
      canRerun={!runs.some(run => run.taskId === detail.taskId && active(run))} onClose={() => setSelected(undefined)}
      onOpenSession={id => { setSelected(undefined); onOpenSession(id); }} />}
  </div>;
}
