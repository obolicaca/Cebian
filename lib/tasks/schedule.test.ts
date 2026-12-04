import { expect, it } from 'vitest';
import { previewSchedule, latestDue, matchesTaskUrl } from './schedule';

it('previews actual monthly dates in the task time zone and recovers only the latest missed occurrence', () => {
  const rule = { kind: 'monthly', expression: '0 9 31 * *', zone: 'Asia/Shanghai' } as const;
  const next = previewSchedule(rule, Date.parse('2026-01-01T00:00Z'));
  expect(next.map(t => new Date(t).toISOString())).toEqual(['2026-01-31T01:00:00.000Z','2026-03-31T01:00:00.000Z','2026-05-31T01:00:00.000Z']);
  expect(latestDue(rule, next[0], Date.parse('2026-06-01T00:00Z'))).toBe(next[2]);
});
it('matches an exact host and whole path segments', () => {
  const rule = {kind:'url', url:'https://example.com/docs', match:'prefix'} as const;
  expect(matchesTaskUrl(rule,'https://example.com/docs/start?v=1')).toBe(true);
  expect(matchesTaskUrl(rule,'https://example.com/docset')).toBe(false);
  expect(matchesTaskUrl(rule,'https://other.example.com/docs')).toBe(false);
});

it('skips the repeated local minute in both hourly previews and catch-up', () => {
  const rule = { kind: 'hourly', expression: '30 * * * *', zone: 'America/New_York' } as const;
  const first = Date.parse('2026-11-01T05:30Z');
  expect(previewSchedule(rule, first, 1)).toEqual([Date.parse('2026-11-01T07:30Z')]);
  expect(latestDue(rule, first - 3600000, Date.parse('2026-11-01T06:59Z'))).toBe(first);
});

it('does not repeat a local minute when a late alarm arrives during the fall-back hour', () => {
  const rule = {kind:'daily', expression:'30 1 * * *', zone:'America/New_York'} as const;
  const first = Date.parse('2026-11-01T05:30Z');
  const late = Date.parse('2026-11-01T06:01Z');
  expect(latestDue(rule, first, late)).toBe(first);
  expect(previewSchedule(rule,late,1)).toEqual([Date.parse('2026-11-02T06:30Z')]);
});

it('matches the exact hostname and path across HTTP(S) schemes and ports', () => {
  const rule = {kind:'url',url:'http://example.org/docs',match:'exact'} as const;
  expect(matchesTaskUrl(rule,'https://example.org:8080/docs?q=1')).toBe(true);
  expect(matchesTaskUrl(rule,'https://sub.example.org/docs')).toBe(false);
  expect(matchesTaskUrl(rule,'ftp://example.org/docs')).toBe(false);
});

it('rejects intervals outside the representable date range', () => {
  const rule = { kind: 'interval', minutes: 200000000000, anchor: 0, zone: 'UTC' } as const;
  expect(() => previewSchedule(rule, Date.now())).toThrow('Invalid interval');
});

it('rejects intervals beyond the timestamp range supported by browser alarms', () => {
  expect(() => previewSchedule({kind:'interval', minutes:Number.MAX_SAFE_INTEGER, anchor:0, zone:'UTC'}, 0)).toThrow();
});
