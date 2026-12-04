import { CronDate } from 'cron-parser';
import { previewSchedule } from '@/lib/tasks/schedule';
import type { TaskSchedule } from '@/lib/tasks/types';

type Frequency = TaskSchedule['kind'];
const frequencies: Frequency[] = ['once', 'interval', 'hourly', 'daily', 'weekly', 'monthly', 'cron', 'url'];
const defaultZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function wallTime(timestamp: number, zone: string) {
  if (!Number.isFinite(timestamp)) return '';
  const date = new CronDate(timestamp, zone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function scheduleFields(schedule?: TaskSchedule) {
  const zone = schedule && 'zone' in schedule ? schedule.zone : defaultZone();
  const expression = schedule && 'expression' in schedule ? schedule.expression : '0 9 * * 1-5';
  const [minute, hour, day, month, weekday] = expression.trim().split(/\s+/);
  const weekdays =
    weekday?.split(',').flatMap((range) => {
      const [first, last = first] = range.split('-').map(Number);
      return [0, 1, 2, 3, 4, 5, 6, 7].filter((n) => n >= first && n <= last).map((n) => n % 7);
    }) ?? [];
  const numeric = (s: string) => /^\d+$/.test(s);
  let kind: Frequency = schedule?.kind ?? 'once';
  // 对话草稿可能包含超出简易控件的表达式，保留原文供编辑。
  if (schedule && 'expression' in schedule && kind !== 'cron') {
    const simple =
      numeric(minute) &&
      month === '*' &&
      (kind === 'hourly' ? hour === '*' : numeric(hour)) &&
      (kind === 'monthly' ? numeric(day) : day === '*') &&
      (kind === 'weekly' ? /^[0-7](-[0-7])?(,[0-7](-[0-7])?)*$/.test(weekday) : weekday === '*');
    if (!simple) kind = 'cron';
  }
  const minutes = schedule?.kind === 'interval' ? schedule.minutes : 30;
  const hours = minutes > 0 && minutes % 60 === 0;
  return {
    kind,
    zone,
    when: schedule?.kind === 'once' ? wallTime(schedule.when, zone) : '',
    interval: String(hours ? minutes / 60 : minutes),
    hours,
    minute: numeric(minute) ? minute : '0',
    time: `${numeric(hour) ? hour.padStart(2, '0') : '09'}:${numeric(minute) ? minute.padStart(2, '0') : '00'}`,
    day: numeric(day) ? day : '1',
    weekdays: weekday === '*' ? [1, 2, 3, 4, 5] : weekdays,
    expression,
    url: schedule?.kind === 'url' ? schedule.url : '',
    match: schedule?.kind === 'url' ? schedule.match : ('exact' as const),
  };
}

type ScheduleFields = ReturnType<typeof scheduleFields>;

function webUrl(value: string) {
  try {
    return ['https:', 'http:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function readSchedule(fields: ScheduleFields, original: TaskSchedule | undefined, now: number): TaskSchedule {
  const { kind, zone, when, day, weekdays, time, minute, expression } = fields;
  if (kind === 'url') {
    if (!webUrl(fields.url)) throw new Error('url');
    if (original?.kind === kind && fields.url.trim() === original.url && fields.match === original.match)
      return original;
    return { kind, url: fields.url.trim(), match: fields.match };
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
  } catch {
    throw new Error('zone');
  }
  if (kind === 'once') {
    let timestamp: number;
    try {
      timestamp =
        original?.kind === 'once' && zone === original.zone && when === wallTime(original.when, zone)
          ? original.when
          : new CronDate(when, zone).getTime();
      if (!when || wallTime(timestamp, zone) !== when) throw new Error();
    } catch {
      throw new Error('wallTime');
    }
    if (original?.kind === kind && original.zone === zone && original.when === timestamp) return original;
    return { kind, when: timestamp, zone };
  }
  if (kind === 'interval') {
    const minutes = Number(fields.interval) * (fields.hours ? 60 : 1);
    if (!Number.isSafeInteger(Number(fields.interval)) || !Number.isSafeInteger(minutes) || minutes < 1)
      throw new Error('interval');
    if (original?.kind === kind && original.minutes === minutes && original.zone === zone) return original;
    const anchor = original?.kind === kind && original.minutes === minutes ? original.anchor : now;
    return { kind, minutes, anchor, zone };
  }
  const [hh, mm] = time.split(':').map(Number);
  if (kind === 'weekly' && !weekdays.length) throw new Error('weekdays');
  const expressions = {
    hourly: `${minute} * * * *`,
    daily: `${mm} ${hh} * * *`,
    weekly: `${mm} ${hh} * * ${weekdays.join(',')}`,
    monthly: `${mm} ${hh} ${day} * *`,
    cron: expression,
  };
  // 相同的规则保留原表达式，以免仅修改名称时重置计划。
  if (original && 'expression' in original) {
    const before = scheduleFields(original);
    if (before.kind !== kind) return { kind, expression: expressions[kind], zone };
    const unchanged =
      kind === 'cron'
        ? before.expression === expression
        : kind === 'hourly'
          ? before.minute === minute
          : before.time === time &&
            (kind !== 'weekly' || String(before.weekdays) === String(weekdays)) &&
            (kind !== 'monthly' || before.day === day);
    if (unchanged) return { ...original, zone };
  }
  return { kind, expression: expressions[kind], zone };
}

function inspectSchedule(fields: ScheduleFields, original?: TaskSchedule, now = Date.now(), finishedOnce = false) {
  const schedule = readSchedule(fields, original, now);
  const next = previewSchedule(schedule, now);
  if (schedule.kind === 'once' && !next.length) {
    if (!finishedOnce || original?.kind !== 'once' || original.when !== schedule.when) throw new Error('future');
  } else if (schedule.kind !== 'url' && !next.length) throw new Error('noNext');
  return { schedule, next };
}

export type { ScheduleFields };
export { defaultZone, frequencies, inspectSchedule, scheduleFields, webUrl };
