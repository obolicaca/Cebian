import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { getDisplayLanguage, t } from '@/lib/i18n';
import { frequencies, type ScheduleFields } from './schedule-form';

const selectClass =
  'h-9 w-full rounded-md border border-input bg-background px-2 text-sm shadow-xs focus-visible:ring-2 focus-visible:ring-ring';
function ZonePicker({ zone, onChange }: { zone: string; onChange: (zone: string) => void }) {
  const [open, setOpen] = useState(false);
  const zones = useMemo(() => {
    if (!open) return [];
    const now = new Date();
    return Array.from(new Set([zone, 'UTC', ...Intl.supportedValuesOf('timeZone')])).map((value) => {
      const parts = new Intl.DateTimeFormat('en', { timeZone: value, timeZoneName: 'longOffset' }).formatToParts(
        now,
      );
      const offset = parts.find((part) => part.type === 'timeZoneName')?.value.replace('GMT', 'UTC');
      return { value, label: `${value} (${offset})` };
    });
  }, [open, zone]);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" aria-label={`${t('chat.taskManager.zone')} · ${zone}`}>
          {zone}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-w-[85vw] p-0">
        <Command>
          <CommandInput placeholder={t('chat.taskManager.zoneSearch')} />
          <CommandList>
            <CommandEmpty>{t('chat.taskManager.noMatches')}</CommandEmpty>
            {zones.map((z) => (
              <CommandItem
                key={z.value}
                value={z.label.replaceAll('_', ' ')}
                onSelect={() => {
                  onChange(z.value);
                  setOpen(false);
                }}
              >
                {z.label}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function TaskScheduleFields({
  fields,
  onChange,
}: {
  fields: ScheduleFields;
  onChange: (fields: ScheduleFields) => void;
}) {
  const patch = (changes: Partial<ScheduleFields>) => onChange({ ...fields, ...changes });
  const { kind } = fields;
  const dayFormat = new Intl.DateTimeFormat(getDisplayLanguage() || undefined, {
    weekday: 'short',
    timeZone: 'UTC',
  });
  return (
    <>
      <label>
        {t('chat.taskManager.frequency')}
        <select
          className={selectClass}
          value={kind}
          onChange={(e) => patch({ kind: e.target.value as ScheduleFields['kind'] })}
        >
          {frequencies.map((f) => (
            <option key={f} value={f}>
              {t(`chat.taskManager.${f}`)}
            </option>
          ))}
        </select>
      </label>
      {kind === 'url' ? (
        <>
          <label>
            {t('chat.taskManager.triggerUrl')}
            <Input
              type="url"
              placeholder="https://example.com/docs"
              value={fields.url}
              onChange={(e) => patch({ url: e.target.value })}
            />
          </label>
          <label>
            {t('chat.taskManager.path')}
            <select
              className={selectClass}
              value={fields.match}
              onChange={(e) => patch({ match: e.target.value as ScheduleFields['match'] })}
            >
              <option value="exact">{t('chat.taskManager.exact')}</option>
              <option value="prefix">{t('chat.taskManager.prefix')}</option>
            </select>
          </label>
        </>
      ) : (
        <div className="grid gap-1">
          {t('chat.taskManager.zone')}
          <ZonePicker zone={fields.zone} onChange={(zone) => patch({ zone })} />
        </div>
      )}
      {kind === 'once' && (
        <label>
          {t('chat.scheduledTasks.when')}
          <Input type="datetime-local" value={fields.when} onChange={(e) => patch({ when: e.target.value })} />
        </label>
      )}
      {kind === 'interval' && (
        <div className="grid grid-cols-2 gap-2">
          <label>
            {t('chat.taskManager.interval')}
            <Input
              type="number"
              min="1"
              value={fields.interval}
              onChange={(e) => patch({ interval: e.target.value })}
            />
          </label>
          <label>
            {t('chat.taskManager.unit')}
            <select
              className={selectClass}
              value={fields.hours ? 'hours' : 'minutes'}
              onChange={(e) => patch({ hours: e.target.value === 'hours' })}
            >
              <option value="minutes">{t('chat.taskManager.minutes')}</option>
              <option value="hours">{t('chat.taskManager.hours')}</option>
            </select>
          </label>
        </div>
      )}
      {kind === 'hourly' && (
        <label>
          {t('chat.taskManager.minute')}
          <Input
            type="number"
            min="0"
            max="59"
            value={fields.minute}
            onChange={(e) => patch({ minute: e.target.value })}
          />
        </label>
      )}
      {kind === 'monthly' && (
        <label>
          {t('chat.taskManager.day')}
          <Input
            type="number"
            min="1"
            max="31"
            value={fields.day}
            onChange={(e) => patch({ day: e.target.value })}
          />
        </label>
      )}
      {kind === 'weekly' && (
        <div className="flex flex-wrap gap-1">
          {[1, 2, 3, 4, 5, 6, 0].map((d) => {
            const selected = fields.weekdays.includes(d);
            return (
              <Button
                key={d}
                size="xs"
                variant={selected ? 'secondary' : 'outline'}
                aria-pressed={selected}
                onClick={() =>
                  patch({ weekdays: selected ? fields.weekdays.filter((n) => n !== d) : [...fields.weekdays, d] })
                }
              >
                {dayFormat.format(Date.UTC(2023, 0, 1 + d))}
              </Button>
            );
          })}
          <Button size="xs" variant="ghost" onClick={() => patch({ weekdays: [1, 2, 3, 4, 5] })}>
            {t('chat.taskManager.workdays')}
          </Button>
        </div>
      )}
      {['daily', 'weekly', 'monthly'].includes(kind) && (
        <label>
          {t('chat.taskManager.time')}
          <Input type="time" value={fields.time} onChange={(e) => patch({ time: e.target.value })} />
        </label>
      )}
      {kind === 'cron' && (
        <label>
          {t('chat.taskManager.cron')}
          <Input value={fields.expression} onChange={(e) => patch({ expression: e.target.value })} />
          <span className="text-xs text-muted-foreground">{t('chat.taskManager.cronHelp')}</span>
        </label>
      )}
    </>
  );
}
export { TaskScheduleFields, selectClass };
