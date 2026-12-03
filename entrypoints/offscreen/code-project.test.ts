import { expect, it, vi } from 'vitest';
import { runCodeProject } from './code-project';

it('keeps a project alive until the five-minute deadline', async () => {
  vi.useFakeTimers();
  const remove = vi.fn();
  vi.stubGlobal('chrome', { runtime: { getURL: (path: string) => path } });
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('document', {
    createElement: () => ({ sandbox: { add: vi.fn() }, remove }),
    body: { append: vi.fn() },
  });
  try {
    const run = runCodeProject({ type: 'code:run', id: 'deadline', language: 'javascript',
      entry: 'main.js', code: 'module.exports = 1;', argsJson: '{}' });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(run).resolves.toEqual({ error: 'Code execution timed out' });
    expect(remove).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
