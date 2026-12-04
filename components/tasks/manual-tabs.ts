import { matchesTaskUrl } from '@/lib/tasks/schedule';
import type { TaskSchedule } from '@/lib/tasks/types';

async function manualTabs(schedule: Extract<TaskSchedule, { kind: 'url' }>) {
  const [current] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (current?.id !== undefined && !current.incognito && matchesTaskUrl(schedule, current.url ?? '')) {
    return { currentId: current.id, choices: [] };
  }
  const choices = (await chrome.tabs.query({})).filter(
    (tab) => tab.id !== undefined && !tab.incognito && matchesTaskUrl(schedule, tab.url ?? ''),
  );
  return { currentId: undefined, choices };
}

export { manualTabs };
