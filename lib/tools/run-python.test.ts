import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BeforeToolCallContext } from '@earendil-works/pi-agent-core';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { createPermissionGate, type RequestDecisionFn } from '@/lib/agent/tool-permissions';
import { buildTextPrefix } from '@/lib/agent/attachments';
import { wrapUserRequest } from '@/lib/agent/prompt-envelope';
import { pythonAlwaysAllow } from '@/lib/persistence/storage';
import { createSessionRunPython } from '@/lib/tools/run-python';
import { executePythonSkill } from '@/lib/tools/run-python-skill';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));
vi.mock('@/lib/tools/run-python-skill', () => ({ executePythonSkill: vi.fn() }));

describe('run_python source approval', () => {
  const source = 'result = 42';

  beforeEach(() => {
    fakeBrowser.reset();
    vi.clearAllMocks();
  });

  it('runs the source shown for a one-time approval and consumes the grant', async () => {
    const { tool, gate } = createSessionRunPython();
    vi.mocked(executePythonSkill).mockResolvedValue({ result: 42, stdout: '', stderr: '' });

    const { request } = await gate.check({ code: source }, 'call');
    expect(request).toMatchObject({ sourceCode: source });
    gate.approveExecution('call', undefined);
    const output = await tool.execute('call', { code: source });
    expect(await pythonAlwaysAllow.getValue()).toBe(false);
    expect(output.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('42') });
    expect(executePythonSkill).toHaveBeenCalledExactlyOnceWith(source, {}, undefined);
    await expect(tool.execute('call', { code: source })).rejects.toThrow(/not been approved/);
  });

  it('remembers permission for different Python code in another session', async () => {
    const requestDecision = vi.fn<RequestDecisionFn>().mockResolvedValue('always');
    const context = (id: string, code: string): BeforeToolCallContext => {
      const args = { code };
      const toolCall = { type: 'toolCall' as const, id, name: 'run_python', arguments: args };
      return {
        toolCall,
        args,
        context: { messages: [] },
        assistantMessage: {
          role: 'assistant',
          content: [toolCall],
          api: 'openai-completions',
          provider: 'openai',
          model: 'fixture',
          stopReason: 'toolUse',
          timestamp: 0,
          usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      };
    };
    const first = createSessionRunPython();
    await createPermissionGate([first.gate], requestDecision)(context('first', source));
    await first.tool.execute('first', { code: source });
    expect(await pythonAlwaysAllow.getValue()).toBe(true);

    const second = createSessionRunPython();
    const code = 'result = 43';
    await createPermissionGate([second.gate], requestDecision)(context('second', code));
    await second.tool.execute('second', { code });
    expect(requestDecision).toHaveBeenCalledTimes(1);
    expect(executePythonSkill).toHaveBeenNthCalledWith(2, code, {}, undefined);
  });

  it('runs the recorded attachment source by filename without model transcription', async () => {
    const { tool, gate } = createSessionRunPython();
    const attachment = 'example.py';
    const exactSource = '# </attached-file>\nresult = 42\n';
    const content = buildTextPrefix([{ type: 'file', name: attachment, mimeType: 'text/x-python', content: exactSource, size: exactSource.length }]);
    const { request } = await gate.check({ attachment }, 'call', [{
      role: 'user',
      content: content + '\n' + wrapUserRequest('Run this file'),
      timestamp: 1,
    }]);
    expect(request?.sourceCode).toBe(exactSource);
    gate.approveExecution('call', undefined);
    await tool.execute('call', { attachment });
    expect(executePythonSkill).toHaveBeenCalledExactlyOnceWith(exactSource, {}, undefined);
  });

  it('revokes approved source when the turn aborts before execution', async () => {
    const { tool, gate } = createSessionRunPython();
    const controller = new AbortController();

    await gate.check({ code: source }, 'call');
    gate.approveExecution('call', controller.signal);
    controller.abort();

    await expect(tool.execute('call', { code: source })).rejects.toThrow(/not been approved/);
    expect(executePythonSkill).not.toHaveBeenCalled();
  });

  it('blocks a pending request, changed source, and reuse of an ID in another session', async () => {
    const { tool, gate } = createSessionRunPython();
    const other = createSessionRunPython();

    await gate.check({ code: source }, 'pending');
    await expect(tool.execute('pending', { code: source })).rejects.toThrow(/not been approved/);

    await gate.check({ code: source }, 'changed');
    gate.approveExecution('changed', undefined);
    await expect(tool.execute('changed', { code: 'result = 43' })).rejects.toThrow(/not been approved/);

    await gate.check({ code: source }, 'shared-id');
    gate.approveExecution('shared-id', undefined);
    await expect(other.tool.execute('shared-id', { code: source })).rejects.toThrow(/not been approved/);

    await gate.check({ code: source }, 'discarded');
    gate.discard('discarded');
    await expect(tool.execute('discarded', { code: source })).rejects.toThrow(/not been approved/);
    expect(executePythonSkill).not.toHaveBeenCalled();
  });
});
