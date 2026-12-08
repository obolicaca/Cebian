// History grouping and sorting independent of the panel.
import type { SessionMeta } from '@/lib/ipc/protocol';

/** 时间分组（仅普通会话参与）。 */
type RecencyBucket = 'today' | 'week' | 'month' | 'older';

/** 列表里可能出现的分组。i18n 键为 `common.historyGroup.<bucket>`。 */
export type HistoryBucket = 'pinned' | RecencyBucket | `day:${number}`;

export interface SessionGroup {
  bucket: HistoryBucket;
  sessions: SessionMeta[];
}

function groupByRecency(sessions: SessionMeta[], now: number, time = (session: SessionMeta) => session.updatedAt): SessionGroup[] {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  // 用日历日做边界，避免固定 24h 偏移在夏令时切换日落到非 0 点。
  // 「7 天内」含今天往前共 7 个自然日，故下界是今天 0 点往前 6 天。
  const weekStartDate = new Date(startOfToday);
  weekStartDate.setDate(weekStartDate.getDate() - 6);
  const monthStartDate = new Date(startOfToday);
  monthStartDate.setDate(monthStartDate.getDate() - 29);
  const todayStart = startOfToday.getTime();
  const weekStart = weekStartDate.getTime();
  const monthStart = monthStartDate.getTime();

  const buckets: Record<RecencyBucket, SessionMeta[]> = {
    today: [],
    week: [],
    month: [],
    older: [],
  };

  for (const session of sessions) {
    if (time(session) >= todayStart) buckets.today.push(session);
    else if (time(session) >= weekStart) buckets.week.push(session);
    else if (time(session) >= monthStart) buckets.month.push(session);
    else buckets.older.push(session);
  }

  const order: RecencyBucket[] = ['today', 'week', 'month', 'older'];
  return order
    .filter((bucket) => buckets[bucket].length > 0)
    .map((bucket) => ({ bucket, sessions: buckets[bucket] }));
}

/** Active history shows pinned rows first, then groups the remaining rows by time. */
export function groupSessions(sessions: SessionMeta[], now: number, executionTime?: (session: SessionMeta) => number): SessionGroup[] {
  const pinned: SessionMeta[] = [];
  const normal: SessionMeta[] = [];
  for (const session of sessions) {
    if (session.archivedAt != null) continue;
    if (session.pinnedAt != null) pinned.push(session);
    else normal.push(session);
  }
  pinned.sort((a, b) => (b.pinnedAt! - a.pinnedAt!) || (b.updatedAt - a.updatedAt));

  const groups: SessionGroup[] = [];
  if (pinned.length > 0) groups.push({ bucket: 'pinned', sessions: pinned });
  if (executionTime) {
    normal.sort((a, b) => executionTime(b) - executionTime(a));
    const days = new Map<number, SessionMeta[]>();
    for (const session of normal) {
      const day = new Date(executionTime(session)).setHours(0, 0, 0, 0);
      const rows = days.get(day);
      if (rows) rows.push(session);
      else days.set(day, [session]);
    }
    for (const [day, rows] of days) groups.push({ bucket: `day:${day}`, sessions: rows });
  } else {
    groups.push(...groupByRecency(normal, now));
  }
  return groups;
}

export function groupArchivedSessions(sessions: SessionMeta[], now: number): SessionGroup[] {
  const archiveTime = (session: SessionMeta) => session.archivedAt ?? session.updatedAt;
  const rows = sessions.filter(session => session.archivedAt != null)
    .sort((a, b) => archiveTime(b) - archiveTime(a) || b.updatedAt - a.updatedAt);
  return groupByRecency(rows, now, archiveTime);
}
