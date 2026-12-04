import { CronExpressionParser } from 'cron-parser';
import type { TaskSchedule } from './types';

function calendar(schedule: Extract<TaskSchedule, {expression:string}>, at: number) {
  if (schedule.expression.trim().split(/\s+/).length !== 5 || !/^[\d\s*,/\-]+$/.test(schedule.expression)) {
    throw new Error('Expected a five-field numeric Cron expression');
  }
  new Intl.DateTimeFormat('en', { timeZone: schedule.zone });
  return CronExpressionParser.parse(schedule.expression, { currentDate: at, tz: schedule.zone });
}

export function previewSchedule(schedule: TaskSchedule, after: number, count = 3): number[] {
  if (schedule.kind === 'url') return [];
  if (schedule.kind === 'once') return Number.isFinite(new Date(schedule.when).getTime()) && schedule.when > after ? [schedule.when] : [];
  if (schedule.kind === 'interval') {
    if (!Number.isSafeInteger(schedule.minutes) || schedule.minutes < 1 || !Number.isFinite(schedule.anchor)) {
      throw new Error('Invalid interval');
    }
    const duration = schedule.minutes * 60000;
    const periods = Math.max(1, Math.floor((after - schedule.anchor) / duration) + 1);
    const times = Array.from({ length: count }, (_, i) => schedule.anchor + (periods + i) * duration);
    if (times.some(time => !Number.isFinite(new Date(time).getTime()))) throw new Error('Invalid interval');
    return times;
  }
  const cron = calendar(schedule, after);
  const results: number[] = [];
  while (results.length < count) {
    const next = cron.next();
    // A spring-forward gap may be shifted by the iterator. Skip the absent wall-clock minute.
    if (!next.getRepeatedTimeShift() && cron.includesDate(next)) results.push(next.getTime());
  }
  return results;
}

export function latestDue(schedule: TaskSchedule, first: number, now: number): number {
  if (schedule.kind === 'once' || schedule.kind === 'url' || first >= now) return first;
  if (schedule.kind === 'interval') {
    const duration = schedule.minutes * 60000;
    return first + Math.floor((now-first)/duration)*duration;
  }
  const cron = calendar(schedule, now+1);
  let last = cron.prev();
  while (last.getRepeatedTimeShift() || !cron.includesDate(last)) last = cron.prev();
  return Math.max(first,last.getTime());
}

export function matchesTaskUrl(schedule: TaskSchedule, candidate: string): boolean {
  if (schedule.kind !== 'url') return false;
  try {
    const page = new URL(candidate);
    const target = new URL(schedule.url);
    if (!['https:', 'http:'].includes(page.protocol) || !['https:', 'http:'].includes(target.protocol) || page.hostname !== target.hostname) return false;
    if (schedule.match === 'exact') return page.pathname === target.pathname;
    const base = target.pathname.replace(/\/$/, '');
    return page.pathname === base || page.pathname.startsWith(base+'/');
  } catch { return false; }
}
