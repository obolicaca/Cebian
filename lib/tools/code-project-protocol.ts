export const MAX_PROJECT_BYTES = 300 * 1024 * 1024;
export const MAX_PROJECT_FILES = 500;
export const MAX_CODE_ARGS = 65_536;
export const CODE_TIMEOUT_MS = 5 * 60 * 1000;
export const MAX_PROJECT_CAPABILITY_BYTES = 2 * 1024 * 1024;

export type CodeLanguage = 'python' | 'javascript';
export type ProjectFile = { path: string; data: Uint8Array<ArrayBuffer> };
export type StagedProjectFile = { path: string; data: Blob };

export interface CodeRun {
  language: CodeLanguage;
  entry: string;
  argsJson: string;
  code?: string;
  files?: StagedProjectFile[];
}

export interface CodeRunRequest extends Omit<CodeRun, 'files'> {
  type: 'code:run';
  id: string;
  hasProjectFiles?: boolean;
  mixed?: boolean;
  skill?: { permissions: string[]; vfsRoot: string | null; tabId?: number };
}

export type CodeCancelRequest = { type: 'code:cancel'; id: string };
export type CodeReply = { resultJson: string; stdout: string; stderr: string } | { error: string };

export function codeLanguage(path: string): CodeLanguage | undefined {
  if (/\.py$/i.test(path)) return 'python';
  if (/\.(?:js|mjs|cjs)$/i.test(path)) return 'javascript';
}

/** 将项目内的路径解析到根目录下。调用方仍需检查该文件确实存在。 */
export function resolveProjectPath(path: string, from = ''): string {
  if (!path || /^(?:\/|[a-z]:)|[\\\u0000-\u001f]/iu.test(path)) throw new Error('Invalid project path');
  const parts = from ? from.split('/') : [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) throw new Error('Path escapes the project');
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}
