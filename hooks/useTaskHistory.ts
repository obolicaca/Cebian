import { liveQuery } from 'dexie';
import { useEffect, useState } from 'react';
import type { SessionMeta } from '@/lib/ipc/protocol';
import { listSessions } from '@/lib/persistence/db';
import { runsBySession, taskHistoryMeta } from '@/lib/persistence/task-db';
import type { TaskRun } from '@/lib/tasks/types';

export async function listTaskHistory() {
  const [rows, linked] = await Promise.all([listSessions(), runsBySession()]);
  const sessions: SessionMeta[] = [];
  const runs = new Map<string, TaskRun>();
  for (const { messages: _messages, ...row } of rows) {
    const run = linked.get(row.id);
    if (!run && row.origin !== 'task') continue;
    if (run) runs.set(row.id, run);
    sessions.push({ ...taskHistoryMeta(row, run), isRunning: run?.status === 'running' || run?.status === 'waiting' });
  }
  return { sessions, runs };
}

const empty = { sessions: [] as SessionMeta[], runs: new Map<string, TaskRun>(), failed: false };

export function useTaskHistory(active: boolean) {
  const [state, setState] = useState({ ...empty, loading: true });
  useEffect(() => {
    if (!active) {
      setState({ ...empty, loading: true });
      return;
    }
    const sub = liveQuery(listTaskHistory).subscribe({
      next: data => setState({ ...data, loading: false, failed: false }),
      error: () => setState({ ...empty, loading: false, failed: true }),
    });
    return () => sub.unsubscribe();
  }, [active]);
  return active ? state : { ...empty, loading: false };
}
