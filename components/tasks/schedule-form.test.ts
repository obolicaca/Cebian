import { describe, expect, it } from 'vitest';
import type { TaskSchedule } from '@/lib/tasks/types';
import { inspectSchedule, scheduleFields } from './schedule-form';

const now = Date.parse('2026-01-01T00:00:00Z');
const zone = 'America/New_York';

describe('task form calendar', () => {
  it('previews a date in the chosen zone and rejects the spring DST gap', () => {
    const fields = { ...scheduleFields(), zone, when: '2026-03-08T03:30' };
    expect(inspectSchedule(fields, undefined, now).next).toEqual([Date.parse('2026-03-08T07:30Z')]);
    expect(() => inspectSchedule({ ...fields, when: '2026-03-08T02:30' }, undefined, now)).toThrow('wallTime');
  });

  it('preserves either occurrence of a saved repeated wall-clock minute when editing', () => {
    for (const iso of ['2026-11-01T05:30:01Z', '2026-11-01T06:30:01Z']) {
      const original = { kind: 'once', zone, when: Date.parse(iso) } as const;
      const fields = scheduleFields(original);
      expect(fields.when).toBe('2026-11-01T01:30');
      expect(inspectSchedule(fields, original, now).schedule).toEqual(original);
    }
  });

  it('allows only the unchanged instant of a finished one-time task in the past', () => {
    const original = { kind: 'once', zone, when: now - 1000 } as const;
    const fields = scheduleFields(original);
    expect(inspectSchedule(fields, original, now, true).next).toEqual([]);
    expect(() => inspectSchedule(fields, original, now)).toThrow('future');
    expect(() => inspectSchedule({ ...fields, when: '2025-12-20T18:59' }, original, now, true)).toThrow('future');
  });

  it('previews a daily rule across the spring DST gap in the selected zone', () => {
    const fields = { ...scheduleFields(), kind: 'daily' as const, zone, time: '02:30' };
    const next = inspectSchedule(fields, undefined, Date.parse('2026-03-07T00:00Z')).next;
    expect(next).toEqual(['2026-03-07T07:30Z', '2026-03-09T06:30Z', '2026-03-10T06:30Z'].map(Date.parse));
  });

  it('round-trips saved calendar and interval plans without resetting the schedule', () => {
    const schedules: TaskSchedule[] = [
      { kind: 'interval', zone, minutes: 120, anchor: now - 1234 },
      { kind: 'hourly', zone, expression: '5 * * * *' },
      { kind: 'daily', zone, expression: '15 7 * * *' },
      { kind: 'weekly', zone, expression: '0 9 * * 1-5' },
      { kind: 'monthly', zone, expression: '0 9 31 * *' },
      { kind: 'cron', zone, expression: '30 19 1 * 1' },
      { kind: 'daily', zone, expression: '0 7,19 * * *' },
      { kind: 'url', url: 'https://example.org/docs', match: 'prefix' },
    ];
    for (const rule of schedules) {
      expect(inspectSchedule(scheduleFields(rule), rule, now).schedule).toEqual(rule);
    }
  });

  it('builds weekday rules, skips absent monthly dates and rejects an empty day selection', () => {
    const fields = { ...scheduleFields(), zone: 'UTC', time: '09:23' };
    expect(inspectSchedule({ ...fields, kind: 'weekly', weekdays: [1, 3] }, undefined, now).schedule).toEqual({
      kind: 'weekly',
      zone: 'UTC',
      expression: '23 9 * * 1,3',
    });
    expect(inspectSchedule({ ...fields, kind: 'monthly', day: '31' }, undefined, now).next).toEqual(
      ['2026-01-31', '2026-03-31', '2026-05-31'].map((day) => Date.parse(day + 'T09:23Z')),
    );
    expect(() => inspectSchedule({ ...fields, kind: 'weekly', weekdays: [] }, undefined, now)).toThrow('weekdays');
  });
});
