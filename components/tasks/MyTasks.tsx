import { composerPreview } from '@/lib/agent/composer-preview';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { useTaskList, useActiveTaskRuns } from '@/hooks/useTasks';
import { getDisplayLanguage, t } from '@/lib/i18n';
import { manualTabs } from './manual-tabs';
import { taskAction, type Task, type TaskSchedule } from '@/lib/tasks/types';
import { showConfirm } from '@/lib/ui/dialog';
import { selectClass } from './TaskScheduleFields';

function describe(schedule: TaskSchedule) {
  const label = t(`chat.taskManager.${schedule.kind}`);
  if (schedule.kind === 'url') return `${t(`chat.taskManager.${schedule.match}`)} · ${schedule.url}`;
  if (schedule.kind === 'interval')
    return `${schedule.minutes} ${t('chat.taskManager.minutes')} · ${schedule.zone}`;
  const rule =
    schedule.kind === 'once'
      ? new Date(schedule.when).toLocaleString(getDisplayLanguage() || undefined, { timeZone: schedule.zone })
      : schedule.expression;
  return `${label} · ${rule} · ${schedule.zone}`;
}

function MyTasks({ onEdit }: { onEdit: (task: Task) => void }) {
  const tasks = useTaskList();
  const runs = useActiveTaskRuns();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [picker, setPicker] = useState<{ task: Task; tabs: chrome.tabs.Tab[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const pending = useRef(false);
  const visible = tasks.filter(
    (task) =>
      (filter === 'all' || (task.schedule.kind === 'url') === (filter === 'url')) &&
      task.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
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
  return (
    <>
      <label className="sr-only" htmlFor="task-search">
        {t('chat.taskManager.search')}
      </label>
      <Input
        id="task-search"
        type="search"
        placeholder={t('chat.taskManager.search')}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <select
        className={selectClass}
        aria-label={t('chat.taskManager.all')}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      >
        {(['all', 'timed', 'url'] as const).map((f) => (
          <option key={f} value={f}>
            {t(`chat.taskManager.${f}`)}
          </option>
        ))}
      </select>
      {!visible.length && (
        <p className="text-sm text-muted-foreground">
          {tasks.length ? t('chat.taskManager.noMatches') : t('chat.scheduledTasks.empty')}
        </p>
      )}
      <ul className="divide-y">
        {visible.map((task) => (
          <li key={task.id} className="grid min-w-0 gap-1.5 py-3 text-sm">
            <div className="flex items-center justify-between gap-2">
              <strong className="break-words min-w-0">{task.name}</strong>
              <Switch
                checked={task.enabled}
                disabled={
                  !!busy || (!task.enabled && task.schedule.kind === 'once' && task.schedule.when <= Date.now())
                }
                aria-label={`${t('chat.taskManager.enabled')} · ${task.name}`}
                onCheckedChange={(enabled) =>
                  void act(task.id, () => taskAction({ action: 'toggle', id: task.id, enabled }))
                }
              />
            </div>
            <p className="line-clamp-2 break-words">
              {composerPreview(task.instruction, task.composerDisplay).trim() ||
                [...(task.selectedSkills ?? []), ...(task.slashPrompts ?? [])]
                  .map((item) => '/' + item.name)
                  .join(' ')}
            </p>
            <p className="break-all text-xs text-muted-foreground">{describe(task.schedule)}</p>
            <p className="text-xs text-muted-foreground">
              {t(task.enabled ? 'chat.taskManager.enabled' : 'chat.taskManager.paused')}
              {task.enabled && task.nextAt && task.schedule.kind !== 'url'
                ? ` · ${t('chat.taskManager.next')} ${new Date(task.nextAt).toLocaleString(getDisplayLanguage() || undefined, { timeZone: task.schedule.zone })}`
                : ''}
            </p>
            <div className="flex flex-wrap gap-1">
              <Button
                size="xs"
                variant="outline"
                disabled={!!busy || active.has(task.id)}
                onClick={() => void act(task.id, () => manual(task))}
              >
                {active.get(task.id) === 'waiting'
                  ? t('chat.taskManager.waiting')
                  : active.has(task.id)
                    ? t('chat.scheduledTasks.running')
                    : t('chat.taskManager.run')}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => onEdit(task)}>
                {t('common.edit')}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={!!busy}
                onClick={() =>
                  void act(task.id, async () => {
                    if (
                      await showConfirm({
                        title: t('chat.taskManager.deleteName', [task.name]),
                        description: t('chat.taskManager.keepRecords'),
                        confirmText: t('common.delete'),
                        destructive: true,
                      })
                    ) {
                      await taskAction({ action: 'delete', id: task.id });
                    }
                  })
                }
              >
                {t('common.delete')}
              </Button>
            </div>
          </li>
        ))}
      </ul>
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
