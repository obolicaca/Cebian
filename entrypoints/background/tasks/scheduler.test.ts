import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { taskDb } from '@/lib/persistence/task-db';
import type { TaskInput } from '@/lib/tasks/types';
import { TaskScheduler } from './scheduler';

vi.mock('@/lib/i18n', () => ({ t: (key:string) => key }));

const start = Date.UTC(2026,11,4,9);
const input: TaskInput = { name:'summary', instruction:'summarize', model:{provider:'test',modelId:'m'},
  approvalPolicy:'ask', schedule:{kind:'interval', anchor:start, minutes:1, zone:'UTC'} };
afterEach(async () => {
  await Promise.all(taskDb.tables.map(table=>table.clear()));
  vi.useRealTimers();
});
it('claims only the most recent missed minute even for duplicate alarms and leaves manual runs independent',async()=>{
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(start);
  const execute = vi.fn(async ()=>'ok');
  const scheduler = new TaskScheduler(execute, async()=>{});
  const taskId = await scheduler.save(input);
  vi.setSystemTime(start+185000);
  await Promise.all([scheduler.due(taskId),scheduler.due(taskId)]);
  await scheduler.manual(taskId);
  await vi.waitFor(async()=>expect(await taskDb.runs.where('status').equals('success').count()).toBe(2));
  expect(execute).toHaveBeenCalledTimes(2);
  const runs = await taskDb.runs.toArray();
  const timed = runs.find(row=>row.trigger==='schedule');
  expect(timed?.scheduledAt).toBe(start+180000);
  expect(await taskDb.runInputs.bulkGet(runs.map(run => run.id))).toEqual(
    runs.map(run => ({ runId: run.id, input })),
  );
  expect((await taskDb.tasks.get(taskId))?.nextAt).toBe(start+240000);
});
it('keeps a running snapshot after edits and deletion, and records overlapping navigation as skipped', async()=>{
  let finish!: (result:string)=>void;
  const executor = vi.fn(()=> new Promise<string>(resolve=>{finish=resolve;}));
  const scheduler = new TaskScheduler(executor, async()=>{});
  const url = 'https://example.org/releases';
  const draft: TaskInput = {
    ...input,
    sourceSessionId: crypto.randomUUID(),
    targetUrl: url,
    schedule: { kind: 'url', url, match: 'prefix' },
    attachments: [{ type: 'file', name: 'notes.txt', mimeType: 'text/plain', content: 'input', size: 5 }],
    slashPrompts: [{ name: 'summary', body: 'Keep important details' }],
    selectedSkills: [{ name: 'news', filePath: '/skills/news/SKILL.md' }],
    composerDisplay: { text: '/news summarize', references: [{ kind: 'skill', name: 'news', from: 0, to: 5 }] },
  };
  const id = await scheduler.save(draft);
  await scheduler.navigate(7,url);
  await scheduler.navigate(7,url+'?q=2');
  await scheduler.navigate(7,'https://example.org/');
  await scheduler.navigate(7,url+'/v1');
  expect(executor).toHaveBeenCalledTimes(1);
  expect(await taskDb.runs.where('status').equals('skipped').count()).toBe(1);
  await scheduler.save({...draft,name:'renamed'},id);
  await scheduler.toggle(id,false);
  await scheduler.remove(id);
  finish('original result');
  await vi.waitFor(async()=>expect(await taskDb.runs.where('status').equals('success').count()).toBe(1));
  const [ran, skipped] = await Promise.all([
    taskDb.runs.where('status').equals('success').first(),
    taskDb.runs.where('status').equals('skipped').first(),
  ]);
  expect(ran?.name).toBe(input.name);
  expect(ran).not.toHaveProperty('input');
  expect(await taskDb.runInputs.toArray()).toEqual([{ runId: ran?.id, input: draft }]);
  expect(skipped?.sessionId).toBeUndefined();
});

it('resumes the original interval without replaying paused occurrences', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const scheduler = new TaskScheduler(async () => 'ok', async () => {});
  const id = await scheduler.save(input);
  await scheduler.toggle(id, false);
  vi.setSystemTime(start + 165000);
  await scheduler.toggle(id, true);
  expect((await taskDb.tasks.get(id))?.nextAt).toBe(start + 180000);
  expect(await taskDb.runs.count()).toBe(0);
});

it('retains a missed occurrence when editing only task text', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  const scheduler = new TaskScheduler(async () => 'ok', async () => {});
  const id = await scheduler.save(input);
  vi.setSystemTime(start + 75_000);
  await scheduler.save({...input, name:'edited', schedule:{ zone:'UTC', minutes:1, kind:'interval', anchor:start }},id);
  expect((await taskDb.tasks.get(id))?.nextAt).toBe(start + 60_000);
});
