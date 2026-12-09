import { composerPreview } from '@/lib/agent/composer-preview';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Clock, Ellipsis, Pencil, Play, Search, Trash2, Zap } from 'lucide-react';
import { DropdownMenu, OverflowMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';
import { useTaskList, useActiveTaskRuns } from '@/hooks/useTasks';
import { getDisplayLanguage, t } from '@/lib/i18n';
import { scheduleFields } from './schedule-form';
import { manualTabs } from './manual-tabs';
import { taskAction, type Task, type TaskSchedule } from '@/lib/tasks/types';
import { showConfirm } from '@/lib/ui/dialog';

function describe(schedule: TaskSchedule) {
  const locale = getDisplayLanguage() || undefined;
  if (schedule.kind === 'url') return t('chat.taskManager.onMatchingPage', [new URL(schedule.url).host]);
  if (schedule.kind === 'interval') return t('chat.taskManager.everyMinutes', [String(schedule.minutes)]);
  if (schedule.kind === 'once') {
    return new Date(schedule.when).toLocaleString(locale, {
      timeZone: schedule.zone, dateStyle: 'medium', timeStyle: 'short',
    });
  }

  const fields = schedule.expression.trim().split(/\s+/);
  const [minute, hour, day, month, weekday] = fields;
  if (fields.length !== 5 || month !== '*') return schedule.expression;
  if (hour === '*' && day === '*' && weekday === '*') {
    if (/^\d+$/.test(minute)) return t('chat.taskManager.hourlyAt', [minute.padStart(2, '0')]);
    const step = /^\*\/(\d+)$/.exec(minute);
    if (step && 60 % Number(step[1]) === 0) return t('chat.taskManager.everyMinutes', [step[1]]);
  }
  if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour)) return schedule.expression;
  const time = hour.padStart(2, '0') + ':' + minute.padStart(2, '0');
  if (weekday === '*' && /^\d+$/.test(day)) return t('chat.taskManager.monthlyAt', [day, time]);
  if (day !== '*') return schedule.expression;
  if (weekday === '*') return t('chat.taskManager.daily') + ' ' + time;
  if (!/^[0-7](-[0-7])?(,[0-7](-[0-7])?)*$/.test(weekday)) return schedule.expression;
  const days = [...new Set(scheduleFields(schedule).weekdays)].sort();
  if (days.length === 7) return t('chat.taskManager.daily') + ' ' + time;
  if (days.join(',') === '1,2,3,4,5') return t('chat.taskManager.workdays') + ' ' + time;
  const format = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
  const names = days.map((d) => format.format(Date.UTC(2023, 0, 1 + d))); // Jan 1, 2023 was Sunday.
  return t('chat.taskManager.weeklyAt', [new Intl.ListFormat(locale, { style: 'short' }).format(names), time]);
}

function preview(task: Task) {
  return composerPreview(task.instruction, task.composerDisplay).trim() ||
    [...(task.selectedSkills ?? []), ...(task.slashPrompts ?? [])].map((item) => '/' + item.name).join(' ');
}

function MyTasks({ onEdit }: { onEdit: (task: Task) => void }) {
  const tasks = useTaskList();
  const runs = useActiveTaskRuns();
  const [detailId, setDetailId] = useState<string | null>(null);
  const detail = tasks.find((task) => task.id === detailId);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [picker, setPicker] = useState<{ task: Task; tabs: chrome.tabs.Tab[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const pending = useRef(false);
  const query = search.trim().toLocaleLowerCase();
  const urlCount = tasks.filter((task) => task.schedule.kind === 'url').length;
  const visible = tasks.filter(
    (task) =>
      (filter === 'all' || (task.schedule.kind === 'url') === (filter === 'url')) &&
      (!query || (task.name + ' ' + preview(task)).toLocaleLowerCase().includes(query)),
  );
  const active = new Map(
    runs.map((r) => [r.taskId, r.status]),
  );

  async function act(id: string, action: () => Promise<unknown>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(id);
    try {
      await action();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }
  async function run(task: Task, tabId?: number) {
    await taskAction({ action: 'run', id: task.id, tabId });
    setPicker(null);
    toast.success(t('chat.taskManager.started'));
  }
  async function manual(task: Task) {
    if (task.schedule.kind !== 'url') return run(task);
    const { currentId, choices } = await manualTabs(task.schedule);
    if (currentId !== undefined) return run(task, currentId);
    setPicker({ task, tabs: choices });
  }
  function renderSwitch(task: Task) {
    return (
      <Switch
        checked={task.enabled}
        disabled={!!busy || (!task.enabled && task.schedule.kind === 'once' && task.schedule.when <= Date.now())}
        aria-label={`${t('chat.taskManager.enabled')} · ${task.name}`}
        onCheckedChange={(enabled) => void act(task.id, () => taskAction({ action: 'toggle', id: task.id, enabled }))}
      />
    );
  }
  function runLabel(task: Task) {
    if (active.get(task.id) === 'waiting') return t('chat.taskManager.waiting');
    return t(active.has(task.id) ? 'chat.scheduledTasks.running' : 'chat.taskManager.run');
  }
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label={t('chat.taskManager.all')} className="flex flex-wrap gap-[3px]">
          {(['all', 'timed', 'url'] as const).map((kind) => (
            <Button key={kind} variant="ghost" size="sm" aria-pressed={filter === kind}
              className="h-[31px] gap-1 rounded-lg px-2 text-[0.929em] font-normal text-muted-foreground aria-pressed:bg-muted aria-pressed:font-semibold aria-pressed:text-foreground"
              onClick={() => setFilter(kind)}>
              {t(kind === 'url' ? 'chat.taskManager.triggered' : `chat.taskManager.${kind}`)}
              {kind !== 'all' && <span className="text-xs tabular-nums text-muted-foreground">
                {kind === 'url' ? urlCount : tasks.length - urlCount}
              </span>}
            </Button>
          ))}
        </div>
        <label className="flex h-9 w-[172px] max-w-full items-center gap-[7px] rounded-lg border bg-[var(--field-surface)] px-2.5 text-muted-foreground focus-within:outline-2 focus-within:outline-ring max-[410px]:w-[133px] max-[320px]:w-full">
          <Search aria-hidden className="size-[17px] shrink-0" />
          <input type="search" aria-label={t('chat.taskManager.search')} placeholder={t('chat.taskManager.search')}
            value={search} onChange={(e) => setSearch(e.target.value)}
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none" />
        </label>
      </div>
      {!visible.length ? (
        <p className="rounded-[10px] border border-dashed p-6 text-center text-sm text-muted-foreground">
          {tasks.length ? t('chat.taskManager.noMatches') : t('chat.scheduledTasks.empty')}
        </p>
      ) : (
        <ul className="divide-y rounded-[10px] border bg-card">
          {visible.map((task) => {
            const Icon = task.schedule.kind === 'url' ? Zap : Clock;
            return (
              <li key={task.id} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-[11px] p-[13px] max-[410px]:gap-[7px] max-[410px]:p-[9px]">
                <span className="grid size-[34px] place-items-center rounded-lg bg-muted text-muted-foreground max-[410px]:size-7">
                  <Icon aria-hidden className="size-[17px]" />
                </span>
                <div className="min-w-0">
                  <button type="button" className="rounded-sm text-start font-semibold wrap-anywhere focus-visible:outline-ring" onClick={() => setDetailId(task.id)}>
                    {task.name}
                  </button>
                  <p className="mt-[3px] wrap-anywhere text-muted-foreground">{preview(task)}</p>
                  <div className="mt-[7px] flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span className="inline-flex min-w-0 items-center gap-[5px]"><Icon aria-hidden className="size-3.5 shrink-0" /><span className="wrap-anywhere">{describe(task.schedule)}</span></span>
                    <span className={task.enabled ? 'inline-flex items-center gap-1.5 text-success' : 'inline-flex items-center gap-1.5'}>
                      <span className="size-[7px] shrink-0 rounded-full bg-current" />
                      {t(task.enabled ? 'chat.taskManager.enabled' : 'chat.taskManager.paused')}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-[5px] max-[410px]:gap-px">
                  {renderSwitch(task)}
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="icon-sm" variant="ghost" aria-label={`${t('common.moreActions')} · ${task.name}`}
                        title={t('common.moreActions')} className="size-[34px] max-[410px]:w-[29px]"><Ellipsis /></Button>
                    </DropdownMenuTrigger>
                    <OverflowMenuContent align="end">
                      <DropdownMenuItem disabled={!!busy || active.has(task.id)} onSelect={() => void act(task.id, () => manual(task))}>
                        <Play />{runLabel(task)}
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => onEdit(task)}><Pencil />{t('common.edit')}</DropdownMenuItem>
                      <DropdownMenuItem disabled={!!busy} variant="destructive" onSelect={() => void act(task.id, async () => {
                        if (await showConfirm({
                          title: t('chat.taskManager.deleteName', [task.name]),
                          description: t('chat.taskManager.keepRecords'),
                          confirmText: t('common.delete'),
                          destructive: true,
                        })) await taskAction({ action: 'delete', id: task.id });
                      })}><Trash2 />{t('common.delete')}</DropdownMenuItem>
                    </OverflowMenuContent>
                  </DropdownMenu>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {detail && (
        <Dialog open onOpenChange={(open) => { if (!open) setDetailId(null); }}>
          <DialogContent className="max-h-[85dvh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 pr-6 text-start">
                <span className="grid size-[34px] shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                  {detail.schedule.kind === 'url' ? <Zap size={17} /> : <Clock size={17} />}
                </span>
                <span className="min-w-0 flex-1 wrap-anywhere">{detail.name}</span>
              </DialogTitle>
            </DialogHeader>
            <p className="whitespace-pre-wrap wrap-anywhere text-sm text-muted-foreground">{preview(detail)}</p>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 border-y py-3 text-sm [&>dt]:text-muted-foreground [&>dd]:wrap-anywhere">
              <dt>{t('chat.taskManager.enabled')}</dt><dd>{renderSwitch(detail)}</dd>
              <dt>{t('chat.taskManager.frequency')}</dt><dd>{describe(detail.schedule)}</dd>
              {detail.schedule.kind === 'url'
                ? <><dt>{t(`chat.taskManager.${detail.schedule.match}`)}</dt><dd>{detail.schedule.url}</dd></>
                : <><dt>{t('chat.taskManager.zone')}</dt><dd>{detail.schedule.zone}</dd></>}
              <dt>{t('chat.taskManager.next')}</dt>
              <dd>{!detail.enabled ? t('chat.taskManager.paused') : detail.schedule.kind === 'url'
                ? t('chat.taskManager.url') : detail.nextAt
                  ? new Date(detail.nextAt).toLocaleString(getDisplayLanguage() || undefined, { timeZone: detail.schedule.zone }) : '—'}</dd>
              <dt>{t('chat.taskRecords.model')}</dt><dd>{detail.model.modelId}</dd>
              <dt>{t('chat.taskManager.approval')}</dt><dd>{t(`chat.approval.${detail.approvalPolicy}`)}</dd>
            </dl>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={!!busy || active.has(detail.id)} onClick={() => void act(detail.id, () => manual(detail))}>
                <Play />{runLabel(detail)}
              </Button>
              <Button size="sm" variant="outline" onClick={() => { setDetailId(null); onEdit(detail); }}>
                <Pencil />{t('common.edit')}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
      {picker && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setPicker(null);
          }}
        >
          <DialogContent className="max-h-[80dvh] overflow-auto">
            <DialogHeader>
              <DialogTitle>{t('chat.taskManager.chooseTab')}</DialogTitle>
            </DialogHeader>
            {!picker.tabs.length && (
              <p className="text-sm text-muted-foreground">{t('chat.taskManager.noTabs')}</p>
            )}
            {picker.tabs.map((tab) => (
              <Button
                key={tab.id}
                disabled={!!busy}
                variant="outline"
                className="grid h-auto min-w-0 justify-stretch gap-1 text-left"
                onClick={() => void act(picker.task.id, () => run(picker.task, tab.id))}
              >
                <span className="truncate">{tab.title}</span>
                <span className="truncate text-xs text-muted-foreground">{tab.url}</span>
              </Button>
            ))}
            <Button variant="outline" onClick={() => setPicker(null)}>
              {t('common.cancel')}
            </Button>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

export { MyTasks };
