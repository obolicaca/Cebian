import { isFolderRelativePath, MAX_FOLDER_FILES, MAX_PROJECT_ARCHIVE_BYTES } from '@/lib/agent/folder-attachment';
import { hasArchivePathConflict } from './archive-types';
import { readPackedSkillEntries } from '@/lib/ai-config/skill-packed-archive';

export async function readChatPackedArchive(file: File): Promise<{ path: string; file: Blob }[]> {
  if (file.size > MAX_PROJECT_ARCHIVE_BYTES) throw new Error('Project archive exceeds the upload limit');
  const paths = new Map<string, boolean>();
  let total = 0;
  const entries = await readPackedSkillEntries(file, (name, size, directory) => {
    const path = name.endsWith('/') && directory ? name.slice(0, -1) : name;
    if (!isFolderRelativePath(path) || paths.has(path) || paths.size >= MAX_FOLDER_FILES) {
      throw new Error('Archive contains an invalid path or exceeds the entry limit');
    }
    paths.set(path, directory);
    if (directory) return;
    total += size;
    if (total > MAX_PROJECT_ARCHIVE_BYTES) throw new Error('Archive exceeds the expanded byte limit');
    return path;
  }, unsupported => new Error(unsupported ? 'Unsupported archive encryption or layout' : 'Could not read archive'));
  if (!entries.length || hasArchivePathConflict(paths)) throw new Error('Archive paths conflict or no files were found');
  return entries.map(([path, bytes]) => ({ path, file: new Blob([bytes.slice().buffer]) }));
}
