import { ensureOffscreen, resetOffscreenIfMissing } from './offscreen';
import { MAX_PYTHON_SOURCE_LENGTH, type PythonSkillRunRequest, type PythonSkillRunResponse } from './python-skill-protocol';

export async function executePythonSkill(code: string, args: unknown, signal?: AbortSignal) {
  const argsJson = JSON.stringify(args);
  if (argsJson === undefined || argsJson.length > 65536) throw new Error('Invalid or oversized Python arguments');
  if (code.length > MAX_PYTHON_SOURCE_LENGTH) throw new Error('Python script exceeds the input limit');
  await ensureOffscreen();
  signal?.throwIfAborted();

  const request: PythonSkillRunRequest = { type: 'python-skill:run', id: crypto.randomUUID(), code, argsJson };
  const abort = () => { void chrome.runtime.sendMessage({ type: 'python-skill:cancel', id: request.id }).catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const response: PythonSkillRunResponse | undefined = await chrome.runtime.sendMessage(request).catch(async (error: unknown) => {
      await resetOffscreenIfMissing().catch(() => {});
      throw error;
    });
    signal?.throwIfAborted();
    if (!response || 'error' in response) throw new Error(response?.error ?? 'Python sandbox did not respond');
    return { result: JSON.parse(response.resultJson), stdout: response.stdout, stderr: response.stderr };
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
