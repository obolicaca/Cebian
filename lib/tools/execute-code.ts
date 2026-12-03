import type { AuthorizeAction } from '@/lib/agent/tool-permissions';
import { discardProjectFiles, stageProjectFiles } from '@/lib/persistence/code-project-files';
import { ensureOffscreen, resetOffscreenIfMissing } from './offscreen';
import {
  MAX_CODE_ARGS, type CodeReply, type CodeRunRequest, type ProjectFile,
} from './code-project-protocol';
import { MAX_PYTHON_SOURCE_LENGTH } from './python-skill-protocol';
import { openProjectSkillCapabilities } from './sandbox-rpc';

interface CodeExecution {
  language: CodeRunRequest['language'];
  entry: string;
  args: unknown;
  code?: string;
  files?: ProjectFile[];
  mixed?: boolean;
  skill?: { name: string; sessionId: string; permissions: string[]; tabId?: number; authorize?: AuthorizeAction; pageDocumentId?: string };
}

export async function executeCode(input: CodeExecution, signal?: AbortSignal) {
  const { args, skill, files, ...execution } = input;
  const argsJson = JSON.stringify(args);
  if (argsJson === undefined || argsJson.length > MAX_CODE_ARGS) throw new Error('Invalid or oversized execution arguments');
  if (execution.code !== undefined && execution.code.length > MAX_PYTHON_SOURCE_LENGTH) {
    throw new Error('Code exceeds the input limit');
  }
  await ensureOffscreen();
  signal?.throwIfAborted();
  const id = crypto.randomUUID();
  let scope: ReturnType<typeof openProjectSkillCapabilities> | undefined;
  const abort = () => {
    scope?.dispose();
    void chrome.runtime.sendMessage({ type: 'code:cancel', id }).catch(() => {});
  };
  try {
    if (files) await stageProjectFiles(id, files, signal);
    signal?.throwIfAborted();
    scope = skill && execution.language === 'javascript' && skill.permissions.length
      ? openProjectSkillCapabilities(id, skill.name, skill.sessionId, skill.permissions, skill.tabId, skill.authorize, skill.pageDocumentId)
      : undefined;
    const request: CodeRunRequest = {
      type: 'code:run', id, ...execution, argsJson, hasProjectFiles: !!files, skill: scope?.configuration,
    };
    signal?.addEventListener('abort', abort, { once: true });
    const response: CodeReply | undefined = await chrome.runtime.sendMessage(request).catch(async (error: unknown) => {
      await resetOffscreenIfMissing().catch(() => {});
      throw error;
    });
    signal?.throwIfAborted();
    if (!response || 'error' in response) throw new Error(response?.error ?? 'Code sandbox did not respond');
    return { entry: execution.entry, language: execution.language,
      result: JSON.parse(response.resultJson) as unknown, stdout: response.stdout, stderr: response.stderr };
  } finally {
    signal?.removeEventListener('abort', abort);
    scope?.dispose();
    if (files) await discardProjectFiles(id).catch(() => {});
  }
}
