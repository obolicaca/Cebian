import Dexie, { type EntityTable } from 'dexie';
import type { ProjectFile, StagedProjectFile } from '@/lib/tools/code-project-protocol';

interface StagedProject {
  id: string;
  expiresAt: number;
  files: StagedProjectFile[];
}

const db = new Dexie('cebian-code-project-files') as Dexie & {
  projects: EntityTable<StagedProject, 'id'>;
};
db.version(1).stores({ projects: 'id, expiresAt' });

async function stageProjectFiles(id: string, files: ProjectFile[], signal?: AbortSignal): Promise<void> {
  const now = Date.now();
  await db.transaction('rw', db.projects, async transaction => {
    const abort = () => transaction.abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      signal?.throwIfAborted();
      await db.projects.where('expiresAt').belowOrEqual(now).delete();
      signal?.throwIfAborted();
      // Blob 由 IndexedDB 单独存储，不把大文件塞进消息或序列化记录。
      await db.projects.add({
        id,
        expiresAt: now + 15 * 60 * 1000,
        files: files.map(({ path, data }) => ({ path, data: new Blob([data]) })),
      });
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  });
}

async function takeProjectFiles(id: string): Promise<StagedProjectFile[]> {
  const project = await db.transaction('rw', db.projects, async () => {
    const row = await db.projects.get(id);
    await db.projects.delete(id);
    return row;
  });
  if (!project || project.expiresAt <= Date.now()) {
    throw new Error('Staged code project is unavailable or expired.');
  }
  return project.files;
}

async function discardProjectFiles(id: string): Promise<void> {
  await db.projects.delete(id);
}

async function discardExpiredProjectFiles(): Promise<void> {
  await db.projects.where('expiresAt').belowOrEqual(Date.now()).delete();
}

export { discardExpiredProjectFiles, discardProjectFiles, stageProjectFiles, takeProjectFiles };
