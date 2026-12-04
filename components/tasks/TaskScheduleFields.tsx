import { useMemo, useState } from 'react';
import { ChevronDown } from 'lucide-react';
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
  const label = zone === 'Asia/Shanghai' ? t('chat.taskMaterials.beijing') : zone;
  const zones = useMemo(() => {
    if (!open) return [];
    const now = new Date();
    return Array.from(new Set([zone, 'UTC', ...Intl.supportedValuesOf('timeZone')])).map((value) => {
      const parts = new Intl.DateTimeFormat('en', { timeZone: value, timeZoneName: 'longOffset' }).formatToParts(
        now,
      );
      const offset = parts.find((part) => part.type === 'timeZoneName')?.value.replace('GMT', 'UTC');
      return { value, label: `${value} (${offset})`, keywords: value === 'Asia/Shanghai' ? [t('chat.taskMaterials.beijing')] : [] };
    });
  }, [open, zone]);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" title={zone} aria-label={`${t('chat.taskManager.zone')} · ${zone}`}>
          <span className="truncate">{label}</span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0" />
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
                keywords={z.keywords}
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
      {kind === 'url' ? (
        <>
          <label>
            {t('chat.taskManager.triggerUrl')}
            <Input
              type="url"
              placeholder="https://example.com/releases"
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
        <div className="task-editor-pair">
          <label>
            {t('chat.taskMaterials.frequency')}
            <select
              className={selectClass}
              aria-label={t('chat.taskMaterials.frequency')}
              value={kind}
              onChange={(e) => patch({ kind: e.target.value as ScheduleFields['kind'] })}
            >
              {frequencies.filter(f => f !== 'url').map((f) => (
                <option key={f} value={f}>
                  {t(`chat.taskManager.${f}`)}
                </option>
              ))}
            </select>
          </label>
          <div className="task-editor-field">
            <span>{t('chat.taskManager.zone')}</span>
            <ZonePicker zone={fields.zone} onChange={(zone) => patch({ zone })} />
          </div>
        </div>
      )}
      {kind === 'once' && (
        <div className="task-editor-pair">
          <label>{t('chat.taskMaterials.date')}
            <Input type="date" value={fields.when.split('T')[0]}
              onChange={e => patch({ when: e.target.value + 'T' + (fields.when.split('T')[1] ?? fields.time) })} />
          </label>
          <label>{t('chat.taskManager.time')}
            <Input type="time" value={fields.when.split('T')[1] ?? fields.time}
              onChange={e => patch({ when: fields.when.split('T')[0] + 'T' + e.target.value })} />
          </label>
        </div>
      )}
      {kind === 'interval' && (
        <div className="task-editor-pair">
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
      {['daily', 'weekly', 'monthly'].includes(kind) && <div className="task-editor-pair">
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
          <div className="task-editor-field">
            <label>
              {t('chat.taskMaterials.weekdays')}
              <select multiple size={2} value={fields.weekdays.map(String)}
                onChange={e => patch({ weekdays: Array.from(e.currentTarget.selectedOptions, option => Number(option.value)) })}>
                {[1, 2, 3, 4, 5, 6, 0].map(day => (
                  <option value={day} key={day}>{dayFormat.format(Date.UTC(2023, 0, 1 + day))}</option>
                ))}
              </select>
            </label>
            <div><Button size="xs" variant="ghost" onClick={() => patch({ weekdays: [1, 2, 3, 4, 5] })}>
              {t('chat.taskManager.workdays')}
            </Button></div>
          </div>
        )}
        <label>
          {t('chat.taskManager.time')}
          <Input type="time" value={fields.time} onChange={(e) => patch({ time: e.target.value })} />
        </label>
      </div>}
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
