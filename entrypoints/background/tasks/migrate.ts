import { onceTasks } from '@/lib/persistence/storage';
import { taskDb } from '@/lib/persistence/task-db';
import type { TaskRun } from '@/lib/tasks/types';

export async function migrateOnceTasks() {
  const previous = await onceTasks.getValue();
  if (!previous.length) return;
  await taskDb.transaction('rw',taskDb.tasks,taskDb.runs,async()=>{
    for (const item of previous) {
      if (await taskDb.tasks.get(item.id)) continue;
      const pending = item.status==='scheduled';
      await taskDb.tasks.add({id:item.id,name:item.name,instruction:item.instruction,model:item.model,approvalPolicy:'ask',
        createdAt:item.startedAt ?? item.when,enabled:pending,nextAt:pending ? item.when:undefined,
        schedule:{kind:'once',when:item.when,zone:Intl.DateTimeFormat().resolvedOptions().timeZone}});
      if (!pending) {
        const status: TaskRun['status'] = item.status==='running' ? 'interrupted' : item.status==='success' ? 'success':'failed';
        await taskDb.runs.put({id:item.sessionId,sessionId:item.sessionId,taskId:item.id,name:item.name,model:item.model,
          approvalPolicy:'ask',trigger:'schedule',scheduledAt:item.when,startedAt:item.startedAt ?? item.when,
          endedAt:item.endedAt ?? Date.now(),status,result:item.result});
      }
    }
  });
  await onceTasks.setValue([]);
}
