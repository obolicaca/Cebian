import { isFolderRelativePath } from '@/lib/agent/folder-attachment';
import type { AttachmentFolder } from '@/lib/ui/attachment-preview';
import type { DirEntry } from '../types';

// “/” 仅表示本次上传的根目录。查不到的路径不能回退到真实 VFS。
function lookupAttachment(files: AttachmentFolder['files'], path: string) {
  const relative = path.slice(1);
  if (path !== '/' && (!path.startsWith('/') || !isFolderRelativePath(relative))) return;
  const prefix = relative ? `${relative}/` : '';
  const children = new Map<string, DirEntry>();
  let count = 0;
  for (const file of files) {
    if (file.path === relative) return file;
    if (!file.path.startsWith(prefix)) continue;
    count++;
    const rest = file.path.slice(prefix.length);
    const name = rest.split('/', 1)[0];
    const isDir = name !== rest;
    children.set(name, { name, isDir, size: isDir ? 0 : file.blob.size });
  }
  if (count || path === '/') return { entries: [...children.values()], count };
}

export { lookupAttachment };
