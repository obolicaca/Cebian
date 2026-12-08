import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { LIBRARY_IMPORT_DIR, FOLDER_UPLOAD_DIR, isFolderRelativePath } from '@/lib/agent/folder-attachment';
import { extractFolderAttachments } from '@/lib/agent/message-helpers';
import { validateSkillName } from '@/lib/ai-config/skill-validator';
import { parseFrontmatter } from '@/lib/content/frontmatter';
import { normalizePath, vfs } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DIR, SKILL_ENTRY_FILE, workspaceRootForSession } from '@/lib/persistence/vfs-paths';
import { bytesToBase64, isValidSessionId } from '@/lib/utils';
import { codeLanguage, MAX_PROJECT_BYTES, MAX_PROJECT_FILES, type ProjectFile } from './code-project-protocol';

export type ProjectReference =
  | { type: 'attachment'; id: string }
  | { type: 'skill'; name: string }
  | { type: 'vfs'; path: string };
export type ProjectSnapshot = { name: string; files: ProjectFile[]; digest: string };

function attachmentRoot(sessionId: string, id: string, messages: readonly AgentMessage[]) {
  if (!isValidSessionId(sessionId) || !isValidSessionId(id)) throw new Error('Invalid project attachment ID');
  const relative = `${FOLDER_UPLOAD_DIR}/${id}`;
  const attached = messages.flatMap(message => message.role === 'user' ? extractFolderAttachments(message) : [])
    .find(attachment => attachment.workspacePath === relative || attachment.workspacePath === `${LIBRARY_IMPORT_DIR}/${id}`);
  if (!attached) throw new Error('This project attachment is unavailable in this conversation');
  return { root: `${workspaceRootForSession(sessionId)}/${attached.workspacePath}`, name: attached.name };
}

export function projectLocation(reference: ProjectReference, sessionId: string, messages: readonly AgentMessage[]) {
  if (reference.type === 'attachment') return attachmentRoot(sessionId, reference.id, messages);
  if (reference.type === 'vfs') {
    if (!isValidSessionId(sessionId)) throw new Error('VFS projects require a current conversation workspace');
    const workspace = workspaceRootForSession(sessionId);
    const prefix = workspace + '/';
    const path = reference.path.replace(/\/$/u, '');
    const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path;
    if (!isFolderRelativePath(relative) || relative === '~' || relative.startsWith('~/') ||
      relative === FOLDER_UPLOAD_DIR || relative.startsWith(FOLDER_UPLOAD_DIR + '/')) {
      throw new Error('Choose a project directory inside the current conversation workspace. Use the attachment source for uploads.');
    }
    return { root: prefix + relative, name: relative };
  }
  if (!validateSkillName(reference.name).valid) throw new Error('Invalid Skill name');
  return { root: `${CEBIAN_SKILLS_DIR}/${reference.name}`, name: reference.name };
}

export async function snapshotProject(root: string, name: string, {
  entries, signal, inspect,
}: { entries?: readonly string[]; signal?: AbortSignal; inspect?: { path?: string } } = {}): Promise<ProjectSnapshot> {
  const files: ProjectFile[] = [];
  let totalBytes = 0;
  let ancestor = '';
  for (const segment of normalizePath(root).slice(1).split('/')) {
    signal?.throwIfAborted();
    ancestor += '/' + segment;
    if (!(await vfs.lstat(ancestor)).isDirectory()) {
      throw new Error('Project directory is unavailable or its path contains a link');
    }
  }

  async function visit(prefix: string): Promise<void> {
    const directory = prefix ? `${root}/${prefix}` : root;
    for (const name of (await vfs.readdir(directory)).sort()) {
      signal?.throwIfAborted();
      const path = prefix ? `${prefix}/${name}` : name;
      if (entries && !entries.some(entry => entry === path || entry.startsWith(path + '/'))) continue;
      if (!isFolderRelativePath(path)) throw new Error('Invalid file path in project');
      const fullPath = `${root}/${path}`;
      const stat = await vfs.lstat(fullPath);
      if (stat.isDirectory()) {
        await visit(path);
        continue;
      }
      if (!stat.isFile()) throw new Error('Project contains a link or special file');
      if (files.length >= MAX_PROJECT_FILES || totalBytes + stat.size > MAX_PROJECT_BYTES) {
        throw new Error('Project exceeds the file or byte limit');
      }
      if (inspect && inspect.path !== path) {
        totalBytes += stat.size;
        files.push({ path, data: new Uint8Array() });
        continue;
      }
      const raw = await vfs.readFile(fullPath);
      signal?.throwIfAborted();
      if (typeof raw === 'string') throw new Error('Cannot read project bytes');
      totalBytes += raw.byteLength;
      if (totalBytes > MAX_PROJECT_BYTES) throw new Error('Project exceeds the byte limit');
      files.push({ path, data: raw.buffer instanceof ArrayBuffer ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : new Uint8Array(raw) });
    }
  }

  await visit('');
  files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  if (inspect) return { name, files, digest: '' };
  // 小项目保留旧摘要，让已保存的会话授权仍能匹配。
  const digestFiles: Array<{ path: string; data: string } | { path: string; hash: string }> = [];
  for (const { path, data } of files) {
    signal?.throwIfAborted();
    if (totalBytes <= 10 * 1024 * 1024) digestFiles.push({ path, data: bytesToBase64(data) });
    else {
      const hash = await crypto.subtle.digest('SHA-256', data);
      digestFiles.push({ path, hash: bytesToBase64(new Uint8Array(hash)) });
    }
  }
  signal?.throwIfAborted();
  const bytes = new TextEncoder().encode(JSON.stringify(digestFiles));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  return { name, digest, files };
}

export function inspectProject(project: ProjectSnapshot, path?: string, after?: string) {
  const file = path && project.files.find(file => file.path === path);
  if (file) {
    const limit = 24_576;
    return { path, text: new TextDecoder().decode(file.data.subarray(0, limit)), truncated: file.data.byteLength > limit };
  }
  const prefix = path ? path.replace(/\/$/u, '') + '/' : '';
  const paths = project.files.filter(file => file.path.startsWith(prefix));
  if (path && !paths.length) throw new Error(`Project path not found: ${path}`);
  const matching = after ? paths.filter(file => file.path > after) : paths;
  const page = matching.slice(0, 100);
  return { name: project.name, count: paths.length, files: page.map(({ path }) => ({
    path, language: codeLanguage(path),
  })), next: matching.length > page.length ? page.at(-1)?.path : undefined };
}

export function parseSkillPermissions(markdown: string): string[] {
  const metadata = parseFrontmatter(markdown).data.metadata as { permissions?: unknown } | undefined;
  return Array.isArray(metadata?.permissions)
    ? metadata.permissions.filter((permission): permission is string => typeof permission === 'string')
    : [];
}

export function skillProjectPermissions(project: ProjectSnapshot): string[] {
  const file = project.files.find(file => file.path === SKILL_ENTRY_FILE);
  if (!file) throw new Error('Skill is missing SKILL.md');
  const markdown = new TextDecoder().decode(file.data);
  return parseSkillPermissions(markdown);
}
