import 'fake-indexeddb/auto';
import type { BeforeToolCallContext } from '@earendil-works/pi-agent-core';
import { createPermissionGate, type RequestDecisionFn } from '@/lib/agent/tool-permissions';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { getSkillGrant } from '@/lib/ai-config/skill-grants';
import { normalizePath, vfs } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DIR } from '@/lib/persistence/vfs-paths';
import { executePythonSkill } from '@/lib/tools/run-python-skill';
import { executeCode } from '@/lib/tools/execute-code';
import { createSessionRunSkill } from '@/lib/tools/run-skill';
import { runInSandbox } from '@/lib/tools/sandbox-rpc';
import { MAX_PROJECT_BYTES } from '@/lib/tools/code-project-protocol';

vi.mock('@/lib/i18n', () => ({
  t: (key: string) => key,
}));

vi.mock('@/lib/tools/sandbox-rpc', () => ({
  runInSandbox: vi.fn(async () => ({ ok: true })),
}));

vi.mock('@/lib/tools/run-python-skill', () => ({
  executePythonSkill: vi.fn(async () => ({ result: 42, stdout: '', stderr: '' })),
}));

vi.mock('@/lib/tools/execute-code', () => ({
  executeCode: vi.fn(async () => ({ result: 42, stdout: '', stderr: '' })),
}));

const SKILL = 'snapshot-test';
const SKILL_DIR = `${CEBIAN_SKILLS_DIR}/${SKILL}`;
const SCRIPT = 'scripts/run.js';

function skillMd(permission: string): string {
  return `---\nname: ${SKILL}\ndescription: test\nmetadata:\n  permissions:\n    - ${permission}\n---\nTest`;
}

async function writeSkill(permission: string, script: string): Promise<void> {
  await vfs.rm(SKILL_DIR, { recursive: true, force: true });
  await vfs.mkdir(`${SKILL_DIR}/scripts`, { recursive: true });
  await vfs.writeFile(`${SKILL_DIR}/SKILL.md`, skillMd(permission));
  await vfs.writeFile(`${SKILL_DIR}/${SCRIPT}`, script);
}

describe('runSkillGate 快照绑定', () => {
  let session: ReturnType<typeof createSessionRunSkill>;

  beforeEach(async () => {
    session = createSessionRunSkill('session-1');
    fakeBrowser.reset();
    vi.mocked(runInSandbox).mockClear();
    vi.mocked(executePythonSkill).mockClear();
    vi.mocked(executeCode).mockClear();
    await writeSkill('vfs.read', 'module.exports = "before";');
  });

  it('授权检查后脚本变化则执行失败关闭', async () => {
    const args = { skill: SKILL, script: SCRIPT, args: {}, tabId: 1 };
    const checked = await session.gate.check(args, 'call-script-changed');
    expect(checked.needsGrant).toBe(true);
    await vfs.writeFile(`${SKILL_DIR}/${SCRIPT}`, 'module.exports = "after";');

    const tool = session.tool;
    await expect(tool.execute('call-script-changed', args)).rejects.toThrow(
      /changed while permission approval was pending/i,
    );
  });

  it('always 只持久化授权卡片展示的权限集合', async () => {
    const args = { skill: SKILL, script: SCRIPT, args: {}, tabId: 1 };
    await session.gate.check(args, 'call-always');
    await vfs.writeFile(`${SKILL_DIR}/SKILL.md`, skillMd('chrome.cookies'));

    await session.gate.persistGrant?.(args, 'call-always');

    expect((await getSkillGrant(SKILL))?.permissions).toEqual(['vfs.read']);
    session.gate.discard?.('call-always');
  });

  it('授权检查后权限变化则执行失败关闭', async () => {
    const args = { skill: SKILL, script: SCRIPT, args: {}, tabId: 1 };
    await session.gate.check(args, 'call-permission-changed');
    await vfs.writeFile(`${SKILL_DIR}/SKILL.md`, skillMd('chrome.cookies'));

    const tool = session.tool;
    await expect(tool.execute('call-permission-changed', args)).rejects.toThrow(
      /changed while permission approval was pending/i,
    );
    expect(runInSandbox).not.toHaveBeenCalled();
  });

  it('授权检查后改用另一脚本则执行失败关闭', async () => {
    const checkedArgs = { skill: SKILL, script: SCRIPT, args: {}, tabId: 1 };
    await session.gate.check(checkedArgs, 'call-script-path-changed');
    await vfs.writeFile(`${SKILL_DIR}/scripts/other.js`, 'module.exports = "before";');

    const tool = session.tool;
    await expect(tool.execute('call-script-path-changed', {
      ...checkedArgs,
      script: 'scripts/other.js',
    })).rejects.toThrow(/changed while permission approval was pending/i);
    expect(runInSandbox).not.toHaveBeenCalled();
  });

  it('内容未变化时正常进入沙箱，并且快照不可重放', async () => {
    const args = { skill: SKILL, script: SCRIPT, args: { value: 1 }, tabId: 1 };
    await session.gate.check(args, 'call-unchanged');
    const tool = session.tool;

    const result = await tool.execute('call-unchanged', args);

    expect(result.content).toEqual([{ type: 'text', text: '{\n  "ok": true\n}' }]);
    expect(runInSandbox).toHaveBeenCalledTimes(1);
    await expect(tool.execute('call-unchanged', args)).rejects.toThrow(
      /no authorization snapshot/i,
    );
    expect(runInSandbox).toHaveBeenCalledTimes(1);
  });

  it.each(['main.py', 'tools/nested/main.py'])('从 Skill 内的 %s 运行 Python', async (script) => {
    await vfs.mkdir(`${SKILL_DIR}/tools/nested`, { recursive: true });
    await vfs.writeFile(`${SKILL_DIR}/${script}`, 'result = args["value"]');
    const args = { skill: SKILL, script, args: { value: 42 }, tabId: 1 };

    const checked = await session.gate.check(args, 'call-python');
    expect(checked.request?.permissions).toEqual(['python.offline', 'code.crossLanguage']);
    await session.tool.execute('call-python', args);

    expect(executeCode).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      language: 'python', entry: script, args: args.args, mixed: true,
    }), undefined);
  });

  it.each(['main.js', 'tools/nested/main.js'])('从 Skill 内的 %s 运行 JavaScript', async (script) => {
    await vfs.mkdir(`${SKILL_DIR}/tools/nested`, { recursive: true });
    await vfs.writeFile(`${SKILL_DIR}/${script}`, 'module.exports = fs.readFileSync("SKILL.md", "utf8");');
    const args = { skill: SKILL, script, args: { value: 42 }, tabId: 1 };

    await session.gate.check(args, 'call-javascript');
    await session.tool.execute('call-javascript', args);

    expect(executeCode).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      language: 'javascript', entry: script, args: args.args,
      skill: expect.objectContaining({ permissions: ['javascript.offline', 'vfs.read'] }),
    }), undefined);
  });

  it.each(['../other/main.py', '../other/main.js'])('拒绝越出 Skill 目录的 %s', async (script) => {
    const args = { skill: SKILL, script, tabId: 1 };
    const tool = session.tool;

    await expect(tool.execute('call-outside-skill', args)).rejects.toThrow(/escapes skill directory/i);
    expect(executePythonSkill).not.toHaveBeenCalled();
    expect(runInSandbox).not.toHaveBeenCalled();
  });

  it('拒绝未经规范化的 Python 脚本路径', async () => {
    await vfs.writeFile(`${SKILL_DIR}/main.py`, 'result = 42');
    const tool = session.tool;

    await expect(tool.execute('call-python-alias', {
      skill: SKILL, script: './main.py', tabId: 1,
    })).rejects.toThrow(/normalized Python script path/i);
    expect(executePythonSkill).not.toHaveBeenCalled();
  });

  it('在多个对话中用相同调用 ID 时隔离授权', async () => {
    const args = { skill: SKILL, script: SCRIPT, tabId: 1 };
    await session.gate.check(args, 'shared-call');
    const other = createSessionRunSkill('session-2');
    await expect(other.tool.execute('shared-call', args)).rejects.toThrow(/no authorization snapshot/i);
    await session.tool.execute('shared-call', args);
    expect(runInSandbox).toHaveBeenCalledTimes(1);
  });
});

it.each(['ask', 'full'] as const)('uses %s for both the Skill entry and a target discovered during execution', async policy => {
  const session = createSessionRunSkill('12345678-1234-1234-1234-123456789012');
  const args = { skill: SKILL, script: SCRIPT, tabId: 7 };
  const callId = 'nested-approval';
  await writeSkill('bgFetch', 'module.exports = await bgFetch(args.url);');

  const requests = vi.fn<RequestDecisionFn>()
    .mockResolvedValueOnce('once')
    .mockResolvedValueOnce('denied');
  vi.mocked(executeCode).mockImplementationOnce(async ({ skill }) => {
    await skill?.authorize?.({
      kind: 'manual',
      title: 'Skill GET https://actual.example',
      permissions: ['bgFetch'],
    });
    return { entry: SCRIPT, language: 'javascript', result: 0, stdout: '', stderr: '' };
  });
  const gate = createPermissionGate([session.gate], requests, () => policy);

  expect(await gate({
    toolCall: { type: 'toolCall', id: callId, name: 'run_skill', arguments: args },
    args,
    context: { messages: [] },
  } as unknown as BeforeToolCallContext)).toBeUndefined();
  const result = session.tool.execute(callId, args);
  if (policy === 'full') {
    await expect(result).resolves.toMatchObject({ content: [{ text: expect.stringContaining('"result": 0') }] });
    expect(requests).not.toHaveBeenCalled();
    return;
  }
  await expect(result).rejects.toThrow(/denied/i);
  const [entry, nested] = requests.mock.calls.map(([request]) => request);
  expect(entry.title).toContain(`${SKILL}/${SCRIPT}`);
  expect(nested).toMatchObject({ title: 'Skill GET https://actual.example', toolCallId: callId, alwaysInConversation: true });
  expect(nested.requestId).not.toBe(entry.requestId);
});

it('asks in assist when a running Skill deletes a file (nested delete class)', async () => {
  const session = createSessionRunSkill('12345678-1234-1234-1234-123456789012');
  const args = { skill: SKILL, script: SCRIPT, tabId: 7 };
  const callId = 'nested-unlink';
  await writeSkill('vfs.write', 'module.exports = await vfs.unlink("status.json");');
  const requests = vi.fn<RequestDecisionFn>().mockResolvedValue('denied');
  vi.mocked(executeCode).mockImplementationOnce(async ({ skill }) => {
    await skill?.authorize?.({ kind: 'delete', title: 'Skill unlink: status.json', permissions: ['vfs.write'] });
    return { entry: SCRIPT, language: 'javascript', result: 0, stdout: '', stderr: '' };
  });
  const gate = createPermissionGate([session.gate], requests, () => 'assist');
  expect(await gate({
    toolCall: { type: 'toolCall', id: callId, name: 'run_skill', arguments: args },
    args,
    context: { messages: [] },
  } as unknown as BeforeToolCallContext)).toBeUndefined();
  await expect(session.tool.execute(callId, args)).rejects.toThrow(/denied/i);
  expect(requests).toHaveBeenCalledTimes(1);
  expect(requests.mock.calls[0][0]).toMatchObject({ title: 'Skill unlink: status.json', toolCallId: callId });
});

it.each(['ask', 'assist', 'full'] as const)('starts a webpage JavaScript Skill with prompts only in ask (%s)', async policy => {
  const session = createSessionRunSkill('12345678-1234-1234-1234-123456789012');
  const decide = vi.fn<RequestDecisionFn>().mockResolvedValue('once');
  const gate = createPermissionGate([session.gate], decide, () => policy);
  const id = 'page-skill';
  const args = { skill: SKILL, script: SCRIPT, tabId: 7 };
  await writeSkill('page.executeJs\n    - vfs.write', 'module.exports = await executeInPage("return document.title");');
  vi.mocked(executeCode).mockImplementationOnce(async ({ skill }) => {
    expect(skill?.permissions).toEqual(['page.executeJs', 'vfs.write']);
    expect(skill?.authorize).toBeTypeOf('function');
    return { entry: SCRIPT, language: 'javascript', result: 0, stdout: '', stderr: '' };
  });

  expect(await gate({
    toolCall: { type: 'toolCall', id, name: 'run_skill', arguments: args },
    args,
    context: { messages: [] },
  } as unknown as BeforeToolCallContext)).toBeUndefined();
  expect(await session.tool.execute(id, args)).toMatchObject({
    content: [{ text: expect.stringContaining('"result": 0') }],
  });
  // 网页脚本归入「浏览器与外部工具」类：仅「请求批准」询问。
  if (policy === 'ask') {
    expect(decide).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ permissions: ['page.executeJs', 'vfs.write'] }), undefined,
    );
  } else {
    expect(decide).not.toHaveBeenCalled();
  }
  decide.mockClear();
  await writeSkill('page.executeJs\n    - bgFetch', 'module.exports = await executeInPage("return document.title");');
  const nextId = 'page-skill-with-network-access';
  const result = await gate({
    toolCall: { type: 'toolCall', id: nextId, name: 'run_skill', arguments: args },
    args,
    context: { messages: [] },
  } as unknown as BeforeToolCallContext);
  expect(result).toBeUndefined();
  if (policy !== 'ask') {
    expect(decide).not.toHaveBeenCalled();
  } else {
    expect(decide).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ permissions: ['page.executeJs', 'bgFetch'] }), undefined,
    );
  }
});

it('runs a standalone Skill entry when bundled dependencies exceed the project limit', async () => {
  const session = createSessionRunSkill('12345678-1234-1234-1234-123456789012');
  const decide = vi.fn<RequestDecisionFn>().mockResolvedValue('denied');
  const gate = createPermissionGate([session.gate], decide, () => 'assist');
  const args = { skill: SKILL, script: SCRIPT, tabId: 7 };
  const call = (id: string) => gate({
    toolCall: { type: 'toolCall', id, name: 'run_skill', arguments: args },
    args,
    context: { messages: [] },
  } as unknown as BeforeToolCallContext);
  await writeSkill('vfs.write', 'module.exports = await vfs.exists("status.json");');
  await vfs.writeFile(`${SKILL_DIR}/package.json`, '{"type":"module"}');
  const largeFile = normalizePath(`${SKILL_DIR}/node_modules/large.bin`);
  await vfs.writeFile(largeFile, 'fixture');
  const lstat = vfs.lstat.bind(vfs);
  const sizeStub = vi.spyOn(vfs, 'lstat').mockImplementation(async path => {
    const stat = await lstat(path);
    return path === largeFile ? Object.assign(stat, { size: MAX_PROJECT_BYTES + 1 }) : stat;
  });
  vi.mocked(executeCode).mockImplementationOnce(async ({ files }) => {
    expect(files?.map(file => file.path)).toEqual(['SKILL.md', SCRIPT]);
    return { entry: SCRIPT, language: 'javascript', result: 1, stdout: '', stderr: '' };
  });

  try {
    expect(await call('large-standalone')).toBeUndefined();
    await session.tool.execute('large-standalone', args);
    expect(decide).not.toHaveBeenCalled();
    await vfs.writeFile(`${SKILL_DIR}/${SCRIPT}`, 'module.exports = require("./dependency.js");');
    expect(await call('large-with-dependencies')).toMatchObject({
      block: true, reason: 'Project exceeds the file or byte limit',
    });
  } finally {
    sizeStub.mockRestore();
  }
});
