import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage, BeforeToolCallContext } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { runResult } from '@/entrypoints/background/tasks/run-result';
import type { ApprovalPolicy } from '@/lib/agent/approval-policy';
import {
  createPermissionGate,
  PERMISSION_DENIED_REASON,
  PERMISSION_DISMISSED_REASON,
  type PermissionDecision,
  type PermissionRequest,
  type RequestDecisionFn,
} from '@/lib/agent/tool-permissions';
import {
  resolveVirtualShellSettings,
  virtualShellSettings,
  type VirtualShellSettings,
} from '@/lib/persistence/storage';
import { vfs } from '@/lib/persistence/vfs';
import { taskDb } from '@/lib/persistence/task-db';
import {
  CEBIAN_HOME,
  shellOutputsDirForSession,
  workspaceRootForSession,
} from '@/lib/persistence/vfs-paths';
import { getMCPManager } from '@/lib/mcp/manager';
import type { ShellDocumentExtractor } from '@/lib/shell/types';
import { createSessionTools } from '@/lib/tools';
import { readFileOutput, readShellSpillOutput } from '@/lib/tools/file-output';
import { createFsReadFileTool } from '@/lib/tools/fs-read-file';
import { TOOL_ASK_USER, TOOL_RUN_SHELL } from '@/lib/tools/names';
import { createSessionRunShell } from '@/lib/tools/run-shell';

const SID_MAIN = '77777777-7777-4777-8777-777777777777';
const SID_OTHER = '88888888-8888-4888-8888-888888888888';

const ROOT_MAIN = workspaceRootForSession(SID_MAIN);
const ROOT_OTHER = workspaceRootForSession(SID_OTHER);
const PROTECTED_MEMORY = `${CEBIAN_HOME}/memories/run-shell-test-memory.md`;
const PROTECTED_SKILL = `${CEBIAN_HOME}/skills/run-shell-test-skill/SKILL.md`;
const PROTECTED_PROMPT = `${CEBIAN_HOME}/prompts/run-shell-test-prompt.md`;

const textDecoder = new TextDecoder();

function makeCall(id: string, args: unknown): BeforeToolCallContext {
  return {
    toolCall: { type: 'toolCall', id, name: TOOL_RUN_SHELL, arguments: args },
    args,
    assistantMessage: { role: 'assistant', content: [] },
    context: { systemPrompt: '', messages: [], tools: [] },
  } as unknown as BeforeToolCallContext;
}

async function readText(path: string): Promise<string> {
  const raw = await vfs.readFile(path);
  return raw instanceof Uint8Array ? textDecoder.decode(raw) : String(raw);
}

async function removeTreeSafely(targetPath: string): Promise<void> {
  let st: Awaited<ReturnType<typeof vfs.lstat>>;
  try {
    st = await vfs.lstat(targetPath);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return;
    throw error;
  }
  if (st.isSymbolicLink() || st.isFile()) {
    await vfs.unlink(targetPath);
    return;
  }
  if (st.isDirectory()) {
    for (const name of await vfs.readdir(targetPath)) {
      if (name === '.' || name === '..') continue;
      await removeTreeSafely(`${targetPath}/${name}`);
    }
    await vfs.rmdir(targetPath);
  }
}

async function seedWorkspace(): Promise<void> {
  await vfs.writeFile(
    `${ROOT_MAIN}/logs.txt`,
    [
      '2026-01-01 INFO boot ok',
      '2026-01-01 ERROR db timeout',
      '2026-01-02 WARN cache miss',
      '2026-01-02 ERROR auth failed',
      '2026-01-02 ERROR db timeout',
    ].join('\n') + '\n',
  );
  await vfs.writeFile(
    `${ROOT_MAIN}/items.json`,
    JSON.stringify({
      items: [
        { id: 2, name: 'beta', score: 80 },
        { id: 1, name: 'alpha', score: 95 },
      ],
    }),
  );
  await vfs.writeFile(`${ROOT_MAIN}/a.txt`, 'zebra\napple\nmango\n');
  await vfs.writeFile(`${ROOT_MAIN}/b.txt`, 'mango\nzebra\napple\n');
  await vfs.writeFile(`${ROOT_MAIN}/c.txt`, 'apple\nbanana\nzebra\n');
  await vfs.writeFile(`${ROOT_MAIN}/v1.txt`, 'line1\nold-value\nline3\n');
  await vfs.writeFile(`${ROOT_MAIN}/v2.txt`, 'line1\nnew-value\nline3\n');
  await vfs.writeFile(`${ROOT_MAIN}/del1.txt`, 'delete-me-1\n');
  await vfs.writeFile(`${ROOT_MAIN}/del2.txt`, 'delete-me-2\n');
  await vfs.writeFile(`${ROOT_MAIN}/sub/note.txt`, 'hello-from-sub\n');
  await vfs.writeFile(`${ROOT_OTHER}/secret.txt`, 'other-session-secret\n');
  await vfs.writeFile(PROTECTED_MEMORY, 'protected-memory\n');
  await vfs.writeFile(PROTECTED_SKILL, 'protected-skill\n');
  await vfs.writeFile(PROTECTED_PROMPT, 'protected-prompt\n');
}

describe('run_shell end-to-end (real createPermissionGate + just-bash/browser + cebian-vfs + fakeBrowser)', () => {
  let cleanups: Array<() => void> = [];

  beforeEach(async () => {
    fakeBrowser.reset();
    cleanups = [];
    await seedWorkspace();
  });

  afterEach(async () => {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // ignore cleanup errors on already-disposed instances
      }
    }
    cleanups = [];
    await removeTreeSafely(ROOT_MAIN);
    await removeTreeSafely(ROOT_OTHER);
    await removeTreeSafely(PROTECTED_MEMORY);
    await removeTreeSafely(`${CEBIAN_HOME}/skills/run-shell-test-skill`);
    await removeTreeSafely(PROTECTED_PROMPT);
  });

  function createHarness(
    policy: ApprovalPolicy,
    decision: PermissionDecision | RequestDecisionFn = 'once',
    sessionId = SID_MAIN,
    conversationGrants?: { has(key: string): Promise<boolean>; add(key: string): Promise<void> },
    documentExtractor?: ShellDocumentExtractor,
  ) {
    const shell = createSessionRunShell(sessionId, documentExtractor ? { documentExtractor } : undefined);
    cleanups.push(() => shell.dispose());
    const requestDecision = vi.fn<RequestDecisionFn>(
      typeof decision === 'function' ? decision : async () => decision,
    );
    const beforeToolCall = createPermissionGate(
      [shell.gate],
      requestDecision,
      () => policy,
      sessionId,
      conversationGrants,
    );
    return { shell, requestDecision, beforeToolCall };
  }

  describe('ask / assist / full approval matrix', () => {
    it.each([
      ['ask', false],
      ['assist', false],
      ['full', false],
    ] as const)('readonly command auto-runs under %s policy (prompts=%s)', async (policy, shouldPrompt) => {
      const { shell, requestDecision, beforeToolCall } = createHarness(policy, 'once');
      const args = { command: 'grep ERROR logs.txt | cut -d" " -f3- | sort | uniq -c | sort -rn' };

      const blocked = await beforeToolCall(makeCall('ro-1', args));
      expect(blocked).toBeUndefined();
      expect(requestDecision).toHaveBeenCalledTimes(shouldPrompt ? 1 : 0);
      if (shouldPrompt) {
        const req = requestDecision.mock.calls[0][0];
        expect(req.permissions).toEqual(['shell.readonly']);
        expect(req.sourceCode).toBe(args.command);
        expect(req.alwaysScope).toBe('related');
        expect(req.title).toContain(ROOT_MAIN);
      }

      const result = await shell.tool.execute('ro-1', args);
      expect(result.details.exitCode).toBe(0);
      expect(result.details.stdout).toContain('2 db timeout');
      expect(result.details.stdout).toContain('1 auth failed');
      expect(result.details.cwd).toBe(ROOT_MAIN);
      expect(result.details.truncated).toBe(false);
      expect('status' in result.details).toBe(false);
    });

    it.each([
      ['ask', true],
      ['assist', false],
      ['full', false],
    ] as const)('workspaceWrite command under %s policy (prompts=%s)', async (policy, shouldPrompt) => {
      const { shell, requestDecision, beforeToolCall } = createHarness(policy, 'once');
      const args = {
        command: 'jq -r \'.items | sort_by(.id) | map(.name) | join(",")\' items.json > report.md',
      };

      const blocked = await beforeToolCall(makeCall('wr-1', args));
      expect(blocked).toBeUndefined();
      expect(requestDecision).toHaveBeenCalledTimes(shouldPrompt ? 1 : 0);
      if (shouldPrompt) {
        const req = requestDecision.mock.calls[0][0];
        expect(req.permissions).toEqual(['shell.write']);
        expect(req.sourceCode).toBe(args.command);
        expect(req.alwaysScope).toBe('related');
      }

      const result = await shell.tool.execute('wr-1', args);
      expect(result.details.exitCode).toBe(0);
      expect(result.details.outputFilePath).toBe(`${ROOT_MAIN}/report.md`);
      expect(readFileOutput({
        toolName: TOOL_RUN_SHELL,
        isError: false,
        content: result.content,
        details: result.details,
      }, SID_MAIN)).toBe(`${ROOT_MAIN}/report.md`);

      // 用真实 fs_read_file 工具核验 run_shell 落盘文件
      const readTool = createFsReadFileTool(SID_MAIN);
      const fsReadResult = await readTool.execute('read-back', { path: `${ROOT_MAIN}/report.md` });
      const textBlock = fsReadResult.content[0];
      expect(textBlock.type === 'text' ? textBlock.text : '').toContain('alpha,beta');
    });

    it.each([
      ['ask', true],
      ['assist', true],
      ['full', false],
    ] as const)('destructiveOrDynamic command under %s policy (prompts=%s)', async (policy, shouldPrompt) => {
      const { shell, requestDecision, beforeToolCall } = createHarness(policy, 'once');
      const args = { command: 'rm del1.txt' };

      const blocked = await beforeToolCall(makeCall('rm-1', args));
      expect(blocked).toBeUndefined();
      expect(requestDecision).toHaveBeenCalledTimes(shouldPrompt ? 1 : 0);
      if (shouldPrompt) {
        const req = requestDecision.mock.calls[0][0];
        expect(req.permissions).toEqual(['shell.destructive']);
        expect(req.sourceCode).toBe('rm del1.txt');
        expect(req.alwaysScope).toBe('related');
      }

      const result = await shell.tool.execute('rm-1', args);
      expect(result.details.exitCode).toBe(0);
      expect(await vfs.exists(`${ROOT_MAIN}/del1.txt`)).toBe(false);
    });

    it.each(['ask', 'assist', 'full'] as const)(
      'still blocks system directory removal and invalid paths in %s without prompting',
      async (policy) => {
        const { shell, requestDecision, beforeToolCall } = createHarness(policy, 'always');
        const forbiddenCalls = [
          { command: 'rm -rf /' },
          { command: 'rm -rf ~/.cebian/skills' },
          { command: `rm -rf ${CEBIAN_HOME}` },
          { command: 'rm -rf /workspaces' },
          { command: `rmdir ${ROOT_OTHER}` },
          { command: 'cat /dev/fd/..' },
          { command: 'ls', cwd: '__proto__' },
        ];

        for (let i = 0; i < forbiddenCalls.length; i++) {
          const call = forbiddenCalls[i];
          const res = await beforeToolCall(makeCall(`blk-${policy}-${i}`, call));
          expect(res, JSON.stringify(call)).toMatchObject({ block: true });
          await expect(shell.tool.execute(`blk-${policy}-${i}`, call)).rejects.toThrow(/not been approved/i);
        }
        expect(requestDecision).not.toHaveBeenCalled();
        expect(await vfs.exists(`${CEBIAN_HOME}/skills`)).toBe(true);
        expect(await readText(`${ROOT_OTHER}/secret.txt`)).toBe('other-session-secret\n');
      },
    );

    it.each([
      ['ask', true],
      ['assist', false],
      ['full', false],
    ] as const)('runs curl with network access under %s (prompts=%s)', async (policy, shouldPrompt) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }));
      try {
        const { shell, requestDecision, beforeToolCall } = createHarness(policy, 'once');
        const args = { command: 'curl -s https://api.example.com/data.json | jq -r .ok' };
        expect(await beforeToolCall(makeCall(`net-${policy}`, args))).toBeUndefined();
        expect(requestDecision).toHaveBeenCalledTimes(shouldPrompt ? 1 : 0);
        if (shouldPrompt) expect(requestDecision.mock.calls[0][0].permissions).toEqual(['shell.network']);
        const res = await shell.tool.execute(`net-${policy}`, args);
        expect(res.details.stdout.trim()).toBe('true');
        expect(fetchSpy).toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('keeps commands without curl/wget offline', async () => {
      const { shell, beforeToolCall } = createHarness('full', 'denied');
      const args = { command: 'echo hi' };
      expect(await beforeToolCall(makeCall('offline', args))).toBeUndefined();
      const runner = shell.getRunner();
      const res = await runner.exec({ command: 'curl -s https://api.example.com', mode: 'readonly' });
      expect(res.exitCode).not.toBe(0);
    });

    it.each([
      ['ask', true],
      ['assist', false],
      ['full', false],
    ] as const)('reads freely and asks only for outside-workspace writes under %s (prompts=%s)', async (policy, shouldPrompt) => {
      const { shell, requestDecision, beforeToolCall } = createHarness(policy, 'once');
      const readArgs = { command: `cat ${PROTECTED_MEMORY} ${ROOT_OTHER}/secret.txt` };
      expect(await beforeToolCall(makeCall(`g-read-${policy}`, readArgs))).toBeUndefined();
      const readRes = await shell.tool.execute(`g-read-${policy}`, readArgs);
      expect(readRes.details.stdout).toBe('protected-memory\nother-session-secret\n');

      const writeArgs = { command: 'mkdir -p ~/.cebian/skills/shell-installed && cp a.txt ~/.cebian/skills/shell-installed/SKILL.md' };
      expect(await beforeToolCall(makeCall(`g-write-${policy}`, writeArgs))).toBeUndefined();
      const writeRes = await shell.tool.execute(`g-write-${policy}`, writeArgs);
      expect(writeRes.details.exitCode).toBe(0);
      expect(await readText(`${CEBIAN_HOME}/skills/shell-installed/SKILL.md`)).toBe(await readText(`${ROOT_MAIN}/a.txt`));
      expect(writeRes.details.undoCheckpointId).toBeUndefined();

      // 读取工作区以外属于「查看」类，任何档位自动放行；只有写入在「请求批准」下询问。
      expect(requestDecision).toHaveBeenCalledTimes(shouldPrompt ? 1 : 0);
      if (shouldPrompt) {
        expect(requestDecision.mock.calls[0][0].permissions).toEqual(['shell.globalWrite']);
      }
      await vfs.rm(`${CEBIAN_HOME}/skills/shell-installed`, { recursive: true, force: true });
    });

    it('reuses an always decision for later outside-workspace writes in the same conversation', async () => {
      const { shell, requestDecision, beforeToolCall } = createHarness('ask', 'always');
      for (const [id, command] of [
        ['g1', 'echo one > /uploads/run-shell-g1.txt'],
        ['g2', 'echo two > /uploads/run-shell-g2.txt'],
      ] as const) {
        expect(await beforeToolCall(makeCall(id, { command }))).toBeUndefined();
        await shell.tool.execute(id, { command });
      }
      expect(requestDecision).toHaveBeenCalledTimes(1);
      expect(await readText('/uploads/run-shell-g2.txt')).toBe('two\n');
      await vfs.rm('/uploads/run-shell-g1.txt', { force: true });
      await vfs.rm('/uploads/run-shell-g2.txt', { force: true });
    });

    it('assist auto-approves writes, outside writes, network and browser capture, and asks only for deletes', async () => {
      const { requestDecision, beforeToolCall } = createHarness('assist', 'denied');
      const toolCall = (name: string, id: string, args: unknown) => ({
        ...makeCall(id, args), toolCall: { type: 'toolCall', id, name, arguments: args },
      } as unknown as BeforeToolCallContext);
      const autoCalls: BeforeToolCallContext[] = [
        toolCall('fs_create_file', 'create', { path: `${ROOT_MAIN}/assist-new.txt`, content: 'x' }),
        toolCall('fs_edit_file', 'edit', { path: `${ROOT_MAIN}/a.txt`, old_string: 'zebra', new_string: 'zebra' }),
        makeCall('sh-write', { command: 'echo hi > assist-write.txt' }),
        makeCall('sh-outside', { command: 'echo hi > /uploads/assist-outside.txt' }),
        makeCall('sh-curl', { command: 'curl -s https://api.example.com/data.json' }),
      ];
      for (const call of autoCalls) {
        expect(await beforeToolCall(call), call.toolCall.id).toBeUndefined();
      }
      vi.stubGlobal('chrome', {
        tabs: { get: async () => ({ url: 'https://example.com/' }) },
        webNavigation: { getFrame: async () => ({ url: 'https://example.com/', documentId: 'doc' }) },
      });
      try {
        expect(await beforeToolCall(toolCall('screenshot', 'shot', { tabId: 1 }))).toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
      }
      expect(requestDecision).not.toHaveBeenCalled();

      // 「删除」类（文件工具与命令行一致）仍须询问
      expect(await beforeToolCall(toolCall('fs_delete', 'fs-del', { path: `${ROOT_MAIN}/del1.txt` }))).toMatchObject({ block: true });
      expect(await beforeToolCall(makeCall('sh-rm', { command: 'rm del1.txt' }))).toMatchObject({ block: true });
      expect(requestDecision.mock.calls.map(([request]) => request.toolCallId)).toEqual(['fs-del', 'sh-rm']);
    });

    it('moves a workspace file into an existing system directory and blocks symlink-based system removal', async () => {
      const { shell, beforeToolCall } = createHarness('full', 'denied');
      const mvArgs = { command: 'echo moved > mv-src.txt && mv mv-src.txt /uploads' };
      expect(await beforeToolCall(makeCall('g-mv', mvArgs))).toBeUndefined();
      const mvRes = await shell.tool.execute('g-mv', mvArgs);
      expect(mvRes.details.exitCode).toBe(0);
      expect(await readText('/uploads/mv-src.txt')).toBe('moved\n');
      await vfs.rm('/uploads/mv-src.txt', { force: true });

      const linkArgs = { command: 'ln -s /home h && rm -rf h/user' };
      expect(await beforeToolCall(makeCall('g-link', linkArgs))).toBeUndefined();
      await expect(shell.tool.execute('g-link', linkArgs)).rejects.toThrow(/system/i);
      expect(await vfs.exists(`${CEBIAN_HOME}/skills`)).toBe(true);
      await vfs.unlink(`${ROOT_MAIN}/h`).catch(() => {});
    });

    it.each([
      ['denied', PERMISSION_DENIED_REASON],
      ['dismissed', PERMISSION_DISMISSED_REASON],
    ] as const)('blocks execution and discards approval when user responds %s', async (decision, expectedReason) => {
      const { shell, beforeToolCall } = createHarness('ask', decision);
      const args = { command: 'echo nope > blocked.txt' };

      const gateResult = await beforeToolCall(makeCall(`dec-${decision}`, args));
      expect(gateResult).toEqual({ block: true, reason: expectedReason });
      await expect(shell.tool.execute(`dec-${decision}`, args)).rejects.toThrow(/not been approved/i);
      expect(await vfs.exists(`${ROOT_MAIN}/blocked.txt`)).toBe(false);
    });
  });

  describe('conversationScope reuse vs manual single-use & approval card sanitization', () => {
    it('auto-runs readonly in ask, reuses the workspace-write category without escalating to delete, and isolates across chats', async () => {
      const { shell, requestDecision, beforeToolCall } = createHarness('ask', 'always');

      // 1. 只读命令属于「查看」类，「请求批准」下也不弹窗
      expect(await beforeToolCall(makeCall('ro-a', { command: 'cat a.txt' }))).toBeUndefined();
      await shell.tool.execute('ro-a', { command: 'cat a.txt' });
      expect(await beforeToolCall(makeCall('ro-b', { command: 'wc -l logs.txt' }))).toBeUndefined();
      const ro2 = await shell.tool.execute('ro-b', { command: 'wc -l logs.txt' });
      expect(ro2.details.exitCode).toBe(0);
      expect(requestDecision).not.toHaveBeenCalled();

      // 2. 首次工作区写入选 always → 记录会话级「工作区写入」类别
      expect(await beforeToolCall(makeCall('wr-a', { command: 'echo one > w1.txt' }))).toBeUndefined();
      await shell.tool.execute('wr-a', { command: 'echo one > w1.txt' });
      expect(requestDecision).toHaveBeenCalledTimes(1);
      expect(requestDecision.mock.calls[0][0].permissions).toEqual(['shell.write']);

      // 3. 第二条不同的工作区写入复用同一类别
      expect(await beforeToolCall(makeCall('wr-b', { command: 'echo two > w2.txt' }))).toBeUndefined();
      await shell.tool.execute('wr-b', { command: 'echo two > w2.txt' });
      expect(requestDecision).toHaveBeenCalledTimes(1);

      // 4. 删除 / 动态命令属于「删除」类，绝不复用写入授权
      expect(await beforeToolCall(makeCall('rm-a', { command: 'rm del1.txt' }))).toBeUndefined();
      await shell.tool.execute('rm-a', { command: 'rm del1.txt' });
      expect(requestDecision).toHaveBeenCalledTimes(2);
      expect(requestDecision.mock.calls[1][0].permissions).toEqual(['shell.destructive']);

      // 5. 新对话门禁不共享旧对话的授权
      const otherChat = createHarness('ask', 'once');
      expect(await otherChat.beforeToolCall(makeCall('other-wr', { command: 'echo three > w3.txt' }))).toBeUndefined();
      expect(otherChat.requestDecision).toHaveBeenCalledTimes(1);
    });

    it('keeps manual destructive commands single-use on once and reuses always for the same displayed action', async () => {
      const { shell, requestDecision, beforeToolCall } = createHarness('assist', 'once');

      // once 授权后，再次执行完全相同的删除命令仍须重新确认
      expect(await beforeToolCall(makeCall('rm-once-1', { command: 'rm -f del1.txt' }))).toBeUndefined();
      await shell.tool.execute('rm-once-1', { command: 'rm -f del1.txt' });
      expect(await beforeToolCall(makeCall('rm-once-2', { command: 'rm -f del1.txt' }))).toBeUndefined();
      await shell.tool.execute('rm-once-2', { command: 'rm -f del1.txt' });
      expect(requestDecision).toHaveBeenCalledTimes(2);

      // 对 destructive 命令选 always 后，本会话内同一目录下的同类 destructive 命令不再重复审批；越界/联网等阻断规则不受影响
      const alwaysHarness = createHarness('assist', 'always');
      expect(await alwaysHarness.beforeToolCall(makeCall('rm-d1', { command: 'rm del2.txt' }))).toBeUndefined();
      await alwaysHarness.shell.tool.execute('rm-d1', { command: 'rm del2.txt' });
      expect(await alwaysHarness.beforeToolCall(makeCall('rm-d2', { command: 'eval "echo dynamic"' }))).toBeUndefined();
      await alwaysHarness.shell.tool.execute('rm-d2', { command: 'eval "echo dynamic"' });
      expect(alwaysHarness.requestDecision).toHaveBeenCalledTimes(1);
      expect(alwaysHarness.requestDecision.mock.calls[0][0].alwaysScope).toBe('related');
      expect(await alwaysHarness.beforeToolCall(makeCall('rm-d3', { command: 'rm -rf /' }))).toMatchObject({ block: true });
    });

    it('sanitizes BiDi/control characters and truncates >4 KiB sourceCode in approval requests, and supports legacy gate.check', async () => {
      const captured: PermissionRequest[] = [];
      const { beforeToolCall } = createHarness('ask', async (req) => {
        captured.push(req);
        return 'denied';
      });

      // 写入命令才会在「请求批准」下弹卡（只读命令自动放行）。
      const spoofed = `echo "safe\u202e\x1b[31m\rhidden" > spoof.txt\n\techo "${'🔥'.repeat(1200)}"`;
      await beforeToolCall(makeCall('sanitize-1', { command: spoofed }));
      expect(captured).toHaveLength(1);
      const preview = captured[0].sourceCode!;
      expect(preview).not.toContain('\u202e');
      expect(preview).not.toContain('\x1b');
      expect(preview).not.toContain('\r');
      expect(preview).toContain('\n\t');
      expect(preview.endsWith('…')).toBe(true);
      expect(preview.isWellFormed()).toBe(true);
      expect(new TextEncoder().encode(preview).byteLength).toBeLessThanOrEqual(4096);

      // 兼容旧版无 policy 的 gate.check 路径
      const translate = vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation((key) => key);
      try {
        const legacy = createSessionRunShell(SID_MAIN);
        cleanups.push(() => legacy.dispose());
        const checked = await legacy.gate.check({ command: 'cat a.txt' }, 'legacy-1');
        expect(checked.needsGrant).toBe(true);
        expect(checked.request).toMatchObject({
          title: 'chat_permission_runShell',
          permissions: ['shell.readonly'],
          sourceCode: 'cat a.txt',
          allowAlways: false,
        });
      } finally {
        translate.mockRestore();
      }
    });
  });

  describe('approval binding: anti-tamper, single-use, expiry, abort discard, reset/dispose', () => {
    it('rejects unapproved, tampered, replayed, cross-session, expired, and aborted approvals', async () => {
      const { shell, beforeToolCall } = createHarness('assist', 'once');
      const otherShell = createSessionRunShell(SID_OTHER);
      cleanups.push(() => otherShell.dispose());

      // 1. 未经审批直接执行
      await expect(shell.tool.execute('never-approved', { command: 'cat a.txt' })).rejects.toThrow(/not been approved/i);

      // 2. 审批后篡改参数（command / cwd / timeoutMs）
      const originalArgs = { command: 'cat a.txt', timeoutMs: 5_000 };
      expect(await beforeToolCall(makeCall('tamper-1', originalArgs))).toBeUndefined();
      await expect(
        shell.tool.execute('tamper-1', { command: 'echo hacked > evil.txt', timeoutMs: 5_000 }),
      ).rejects.toThrow(/not been approved/i);
      expect(await vfs.exists(`${ROOT_MAIN}/evil.txt`)).toBe(false);

      // 3. 一次性消费：同一 toolCallId 不可二次执行
      expect(await beforeToolCall(makeCall('replay-1', { command: 'cat a.txt' }))).toBeUndefined();
      const ok = await shell.tool.execute('replay-1', { command: 'cat a.txt' });
      expect(ok.details.exitCode).toBe(0);
      await expect(shell.tool.execute('replay-1', { command: 'cat a.txt' })).rejects.toThrow(/not been approved/i);

      // 4. 跨会话隔离：SID_MAIN 的审批不能在 SID_OTHER 上执行
      expect(await beforeToolCall(makeCall('cross-1', { command: 'cat a.txt' }))).toBeUndefined();
      await expect(otherShell.tool.execute('cross-1', { command: 'cat a.txt' })).rejects.toThrow(/not been approved/i);
      shell.gate.discard('cross-1');

      // 5. 过期/丢弃后 approveExecution 抛错
      expect(() => shell.gate.approveExecution('missing-call-id')).toThrow(/expired/i);

      // 6. 已中止信号调用 approveExecution 立即抛 AbortError 并清理
      const preAborted = new AbortController();
      preAborted.abort();
      await shell.gate.classify({ command: 'cat a.txt' }, 'aborted-approve', []);
      expect(() => shell.gate.approveExecution('aborted-approve', preAborted.signal)).toThrow(/aborted/i);
      await expect(shell.tool.execute('aborted-approve', { command: 'cat a.txt' })).rejects.toThrow(/not been approved/i);

      // 7. 审批后、执行前中止信号触发 → 自动作废待执行凭据
      const turnCtrl = new AbortController();
      expect(await beforeToolCall(makeCall('abort-mid', { command: 'cat a.txt' }), turnCtrl.signal)).toBeUndefined();
      turnCtrl.abort();
      await expect(shell.tool.execute('abort-mid', { command: 'cat a.txt' })).rejects.toThrow(/not been approved/i);

      // 8. reset() 清空待执行凭据与 /tmp，保留持久工作区文件
      const fullHarness = createHarness('full');
      expect(await fullHarness.beforeToolCall(makeCall('tmp-w', { command: 'echo tmp > /tmp/k.txt && echo keep > keep.txt' }))).toBeUndefined();
      await fullHarness.shell.tool.execute('tmp-w', { command: 'echo tmp > /tmp/k.txt && echo keep > keep.txt' });
      expect(await fullHarness.beforeToolCall(makeCall('pending-before-reset', { command: 'cat keep.txt' }))).toBeUndefined();
      fullHarness.shell.reset();
      await expect(fullHarness.shell.tool.execute('pending-before-reset', { command: 'cat keep.txt' })).rejects.toThrow(/not been approved/i);
      expect(await fullHarness.beforeToolCall(makeCall('after-reset', { command: 'test ! -e /tmp/k.txt && cat keep.txt' }))).toBeUndefined();
      const afterReset = await fullHarness.shell.tool.execute('after-reset', { command: 'test ! -e /tmp/k.txt && cat keep.txt' });
      expect(afterReset.details.exitCode).toBe(0);
      expect(afterReset.details.stdout).toBe('keep\n');

      // 9. dispose() 拒绝后续分类与执行
      fullHarness.shell.dispose();
      await expect(fullHarness.shell.gate.classify({ command: 'cat a.txt' }, 'after-dispose', [])).rejects.toThrow(/disposed/i);
      await expect(fullHarness.shell.tool.execute('after-dispose', { command: 'cat a.txt' })).rejects.toThrow(/disposed/i);
    });
  });

  describe('mid-approval virtualShellSettings race & settings resilience', () => {
    it('blocks in beforeToolCall and refuses to persist stale always grants if virtualShellSettings.enabled is turned off mid-approval', async () => {
      const persistedGrants = new Set<string>();
      const conversationGrants = {
        has: async (key: string) => persistedGrants.has(key),
        add: async (key: string) => { persistedGrants.add(key); },
      };

      // 模拟生产 SessionManager：saveGrant 失败时降级为 once，随后由 beforeToolCall 的 revalidate 阻断
      const { shell, requestDecision, beforeToolCall } = createHarness(
        'ask',
        async (_req, _signal, saveGrant) => {
          await virtualShellSettings.setValue({ enabled: false, strictReadOnly: false });
          if (saveGrant) {
            try {
              await saveGrant();
            } catch {
              return 'once';
            }
          }
          return 'always';
        },
        SID_MAIN,
        conversationGrants,
      );
      const args = { command: 'echo should-not-write > raced-disabled.txt' };

      expect(await beforeToolCall(makeCall('race-disable', args))).toMatchObject({
        block: true,
        reason: expect.stringMatching(/disabled in Settings/i),
      });
      expect(persistedGrants.size).toBe(0);
      await expect(shell.tool.execute('race-disable', args)).rejects.toThrow(/not been approved/i);
      expect(await vfs.exists(`${ROOT_MAIN}/raced-disabled.txt`)).toBe(false);

      // 关闭期间下一次调用直接在 preflight 阻断，不弹窗
      const { beforeToolCall: nextGate, requestDecision: nextDecision } = createHarness('full');
      expect(await nextGate(makeCall('after-disable', { command: 'cat a.txt' }))).toMatchObject({
        block: true,
        reason: expect.stringMatching(/disabled in Settings/i),
      });
      expect(nextDecision).not.toHaveBeenCalled();

      // 重新开启后，之前被阻断的写命令绝不能凭借残留授权静默放行，仍须弹窗
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: false });
      requestDecision.mockImplementationOnce(async () => 'denied');
      expect(await beforeToolCall(makeCall('after-reenable', { command: 'echo again > raced-disabled-2.txt' }))).toEqual({
        block: true,
        reason: PERMISSION_DENIED_REASON,
      });
      expect(requestDecision).toHaveBeenCalledTimes(2);
    });

    it('blocks write/destructive calls and never persists stale always grants (conversationScope or manual exactKey) if strictReadOnly flips mid-approval', async () => {
      // 1. workspaceWrite（带 conversationScope）：审批等待期间开启 strictReadOnly 并点击 always → 阻断且不落库
      let flipStrict = true;
      const writeHarness = createHarness('ask', async () => {
        if (flipStrict) {
          await virtualShellSettings.setValue({ enabled: true, strictReadOnly: true });
          return 'always';
        }
        return 'denied';
      });
      const writeArgs = { command: 'echo should-not-write > raced-ro.txt' };
      expect(await writeHarness.beforeToolCall(makeCall('race-ro-write', writeArgs))).toMatchObject({
        block: true,
        reason: expect.stringMatching(/strict read-only/i),
      });
      await expect(writeHarness.shell.tool.execute('race-ro-write', writeArgs)).rejects.toThrow(/not been approved/i);
      expect(await vfs.exists(`${ROOT_MAIN}/raced-ro.txt`)).toBe(false);

      // 之后关闭 strictReadOnly，同会话新写命令必须再次弹窗（证明 shell:workspace-write 未被污染）
      flipStrict = false;
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: false });
      expect(await writeHarness.beforeToolCall(makeCall('after-ro-write', { command: 'echo next > next.txt' }))).toEqual({
        block: true,
        reason: PERMISSION_DENIED_REASON,
      });
      expect(writeHarness.requestDecision).toHaveBeenCalledTimes(2);

      // 2. destructiveOrDynamic（manual exactKey）：审批等待期间开启 strictReadOnly 并点击 always → 同样不落库
      let flipManual = true;
      const manualHarness = createHarness('assist', async () => {
        if (flipManual) {
          await virtualShellSettings.setValue({ enabled: true, strictReadOnly: true });
          return 'always';
        }
        return 'denied';
      });
      const rmArgs = { command: 'rm del1.txt' };
      expect(await manualHarness.beforeToolCall(makeCall('race-ro-rm', rmArgs))).toMatchObject({
        block: true,
        reason: expect.stringMatching(/strict read-only/i),
      });
      expect(await vfs.exists(`${ROOT_MAIN}/del1.txt`)).toBe(true);

      flipManual = false;
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: false });
      expect(await manualHarness.beforeToolCall(makeCall('after-ro-rm', rmArgs))).toEqual({
        block: true,
        reason: PERMISSION_DENIED_REASON,
      });
      expect(manualHarness.requestDecision).toHaveBeenCalledTimes(2);
      expect(await vfs.exists(`${ROOT_MAIN}/del1.txt`)).toBe(true);

      // 3. 纵深防御：beforeToolCall 通过后、execute() 启动前的微窗口内关闭开关或开启 strictReadOnly，execute() 依然拦截
      const postGate = createHarness('full');
      expect(await postGate.beforeToolCall(makeCall('post-gate-disable', writeArgs))).toBeUndefined();
      await virtualShellSettings.setValue({ enabled: false, strictReadOnly: false });
      await expect(postGate.shell.tool.execute('post-gate-disable', writeArgs)).rejects.toThrow(/disabled in Settings/i);

      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: false });
      expect(await postGate.beforeToolCall(makeCall('post-gate-ro', writeArgs))).toBeUndefined();
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: true });
      await expect(postGate.shell.tool.execute('post-gate-ro', writeArgs)).rejects.toThrow(/strict read-only/i);
      expect(await vfs.exists(`${ROOT_MAIN}/raced-ro.txt`)).toBe(false);

      // 4. 等待只读审批期间打开 strictReadOnly，该只读命令仍可安全执行
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: false });
      const roHarness = createHarness('ask', async () => {
        await virtualShellSettings.setValue({ enabled: true, strictReadOnly: true });
        return 'once';
      });
      const roArgs = { command: 'cat a.txt' };
      expect(await roHarness.beforeToolCall(makeCall('race-ro-read', roArgs))).toBeUndefined();
      const roResult = await roHarness.shell.tool.execute('race-ro-read', roArgs);
      expect(roResult.details.exitCode).toBe(0);
      expect(roResult.details.stdout).toContain('zebra');

      // 5. 脏设置值安全回退默认
      expect(resolveVirtualShellSettings({ enabled: 'yes' as unknown as boolean, strictReadOnly: 1 as unknown as boolean })).toEqual({
        enabled: true,
        strictReadOnly: false,
      });
      expect(resolveVirtualShellSettings(null)).toEqual<VirtualShellSettings>({ enabled: true, strictReadOnly: false });
    });

    it('rejects prepare/approve/revalidate/execute cleanly when dispose() or reset() races with async settings lookup', async () => {
      const shell = createSessionRunShell(SID_MAIN);
      cleanups.push(() => shell.dispose());

      // 1. reset() 与 classify() 竞态
      const classifyPromise = shell.gate.classify({ command: 'cat a.txt' }, 'race-reset-1', []);
      shell.reset();
      await expect(classifyPromise).rejects.toThrow(/reset during approval/i);
      expect(() => shell.gate.approveExecution('race-reset-1')).toThrow(/expired/i);

      // 2. reset() 与 revalidate() 竞态（settings 异步查询期间触发 reset）
      await shell.gate.classify({ command: 'echo raced > raced-reval.txt' }, 'race-reval-1', []);
      const revalPromise = shell.gate.revalidate('race-reval-1');
      shell.reset();
      await expect(revalPromise).rejects.toThrow(/reset during approval/i);
      expect(() => shell.gate.approveExecution('race-reval-1')).toThrow(/expired/i);
      await expect(shell.tool.execute('race-reval-1', { command: 'echo raced > raced-reval.txt' })).rejects.toThrow(/not been approved/i);
      expect(await vfs.exists(`${ROOT_MAIN}/raced-reval.txt`)).toBe(false);

      // 3. reset() 与 execute() 竞态（已审批但仍在执行前异步校验设置时触发 reset，绝不落盘）
      const fullHarness = createHarness('full');
      const racedWriteArgs = { command: 'echo raced > raced-exec.txt' };
      expect(await fullHarness.beforeToolCall(makeCall('race-exec-1', racedWriteArgs))).toBeUndefined();
      const execPromise = fullHarness.shell.tool.execute('race-exec-1', racedWriteArgs);
      fullHarness.shell.reset();
      await expect(execPromise).rejects.toThrow(/reset during approval/i);
      expect(await vfs.exists(`${ROOT_MAIN}/raced-exec.txt`)).toBe(false);

      // 4. reset() 与 beforeToolCall 的 saveGrant() 竞态（conversationGrants 场景下不得持久化过期 always 授权）
      const persistedGrants = new Set<string>();
      const conversationGrants = {
        has: async (key: string) => persistedGrants.has(key),
        add: async (key: string) => { persistedGrants.add(key); },
      };
      let saveGrantError: unknown;
      let racedShell!: ReturnType<typeof createSessionRunShell>;
      const saveGrantHarness = createHarness(
        'ask',
        async (_req, _signal, saveGrant) => {
          const savePromise = saveGrant!();
          racedShell.reset();
          try {
            await savePromise;
          } catch (error) {
            saveGrantError = error;
            return 'once';
          }
          return 'always';
        },
        SID_MAIN,
        conversationGrants,
      );
      racedShell = saveGrantHarness.shell;
      const saveGrantArgs = { command: 'echo raced > raced-save-grant.txt' };
      expect(await saveGrantHarness.beforeToolCall(makeCall('race-save-grant', saveGrantArgs))).toMatchObject({
        block: true,
        reason: expect.stringMatching(/expired/i),
      });
      expect(saveGrantError).toBeInstanceOf(Error);
      expect((saveGrantError as Error).message).toMatch(/reset during approval/i);
      expect(persistedGrants.size).toBe(0);
      await expect(racedShell.tool.execute('race-save-grant', saveGrantArgs)).rejects.toThrow(/not been approved/i);
      expect(await vfs.exists(`${ROOT_MAIN}/raced-save-grant.txt`)).toBe(false);

      // 5. revalidate() 在已中止信号或已销毁会话上优先抛出 AbortError / disposed（不误报 expired）
      const abortedCtrl = new AbortController();
      abortedCtrl.abort();
      await expect(shell.gate.revalidate('missing-call-id', abortedCtrl.signal)).rejects.toMatchObject({
        name: 'AbortError',
      });

      // 6. dispose() 与 classify() / revalidate() / execute() 竞态，均按 disposed 拒绝而非 reset during approval
      const disposeRevalShell = createSessionRunShell(SID_MAIN);
      cleanups.push(() => disposeRevalShell.dispose());
      await disposeRevalShell.gate.classify({ command: 'echo raced > raced-dispose-reval.txt' }, 'race-dispose-reval', []);
      const disposeRevalPromise = disposeRevalShell.gate.revalidate('race-dispose-reval');
      disposeRevalShell.dispose();
      await expect(disposeRevalPromise).rejects.toThrow(/disposed/i);
      await expect(disposeRevalShell.gate.revalidate('race-dispose-reval')).rejects.toThrow(/disposed/i);

      const disposeExecHarness = createHarness('full');
      const disposeExecArgs = { command: 'echo raced > raced-dispose-exec.txt' };
      expect(await disposeExecHarness.beforeToolCall(makeCall('race-dispose-exec', disposeExecArgs))).toBeUndefined();
      const disposeExecPromise = disposeExecHarness.shell.tool.execute('race-dispose-exec', disposeExecArgs);
      disposeExecHarness.shell.dispose();
      await expect(disposeExecPromise).rejects.toThrow(/disposed/i);
      expect(await vfs.exists(`${ROOT_MAIN}/raced-dispose-exec.txt`)).toBe(false);

      const disposePromise = shell.gate.classify({ command: 'cat a.txt' }, 'race-dispose-1', []);
      shell.dispose();
      await expect(disposePromise).rejects.toThrow(/disposed/i);
      expect(() => shell.gate.approveExecution('race-dispose-1')).toThrow(/disposed/i);
      await expect(shell.gate.revalidate('race-dispose-1')).rejects.toThrow(/disposed/i);
    });
  });

  describe('adversarial readonly bypass & symlink escape defense', () => {
    it('blocks eval / variable expansion / sed -i under strictReadOnly and escalates them in ask without auto-allow', async () => {
      const adversarial = [
        'eval "echo hack > evil.txt" || true',
        'c=rm; $c a.txt',
        'sed -i \'s/zebra/hacked/\' a.txt',
        'awk \'BEGIN{print 1 > "evil.txt"}\'',
        'echo hack > evil.txt',
      ];

      // 1. strictReadOnly=true：即使 full 模式也全部在 preflight 阻断、零弹窗、VFS 零改动
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: true });
      const strictFull = createHarness('full', 'always');
      for (let i = 0; i < adversarial.length; i++) {
        const res = await strictFull.beforeToolCall(makeCall(`strict-${i}`, { command: adversarial[i] }));
        expect(res, adversarial[i]).toMatchObject({ block: true });
      }
      expect(strictFull.requestDecision).not.toHaveBeenCalled();

      // 2. strictReadOnly=false + ask：全部必须触发审批，绝不落入 readonly（查看类）自动放行
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: false });
      const assistDeny = createHarness('ask', 'denied');
      for (let i = 0; i < adversarial.length; i++) {
        const res = await assistDeny.beforeToolCall(makeCall(`assist-adv-${i}`, { command: adversarial[i] }));
        expect(res, adversarial[i]).toEqual({ block: true, reason: PERMISSION_DENIED_REASON });
      }
      expect(assistDeny.requestDecision).toHaveBeenCalledTimes(adversarial.length);
      expect(await vfs.exists(`${ROOT_MAIN}/evil.txt`)).toBe(false);
      expect(await readText(`${ROOT_MAIN}/a.txt`)).toBe('zebra\napple\nmango\n');
    });

    it('rejects runtime symlink escapes to protected Cebian files and other sessions even on auto-allowed readonly commands', async () => {
      await vfs.symlink(PROTECTED_MEMORY, `${ROOT_MAIN}/leak-memory.md`);
      await vfs.symlink(`${ROOT_OTHER}/secret.txt`, `${ROOT_MAIN}/leak-other.txt`);

      const { shell, requestDecision, beforeToolCall } = createHarness('assist', 'denied');
      expect(await beforeToolCall(makeCall('sym-1', { command: 'cat leak-memory.md || true' }))).toBeUndefined();
      expect(requestDecision).not.toHaveBeenCalled();
      await expect(shell.tool.execute('sym-1', { command: 'cat leak-memory.md || true' })).rejects.toThrow(/security violation/i);

      expect(await beforeToolCall(makeCall('sym-2', { command: 'cat leak-other.txt || true' }))).toBeUndefined();
      await expect(shell.tool.execute('sym-2', { command: 'cat leak-other.txt || true' })).rejects.toThrow(/security violation/i);
    });
  });

  describe('process substitution diff <(sort a) <(sort b) & /dev/fd/.. defense', () => {
    it('runs diff <(sort a.txt) <(sort b.txt) cleanly in readonly (assist & strictReadOnly) and readwrite, while blocking /dev/fd/..', async () => {
      // 1. readonly 自动放行（assist + strictReadOnly=true）：相同排序结果返回 exit 0，不同返回 exit 1 且不抛错
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: true });
      const roHarness = createHarness('assist', 'denied');
      const sameCmd = { command: 'diff <(sort a.txt) <(sort b.txt)' };
      expect(await roHarness.beforeToolCall(makeCall('ps-same', sameCmd))).toBeUndefined();
      expect(roHarness.requestDecision).not.toHaveBeenCalled();
      const sameRes = await roHarness.shell.tool.execute('ps-same', sameCmd);
      expect(sameRes.details.exitCode).toBe(0);
      expect(sameRes.details.stdout).toBe('');

      const diffCmd = { command: 'diff -u <(sort a.txt) <(sort c.txt)' };
      expect(await roHarness.beforeToolCall(makeCall('ps-diff', diffCmd))).toBeUndefined();
      const diffRes = await roHarness.shell.tool.execute('ps-diff', diffCmd);
      expect(diffRes.details.exitCode).toBe(1);
      expect(diffRes.details.stdout).toContain('+banana');
      expect(diffRes.details.stdout).toContain('-mango');

      // 2. readwrite 模式下进程替换重定向写文件，产物精确指向用户文件（不含 /dev/fd/*）
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: false });
      const rwHarness = createHarness('full');
      const rwCmd = { command: 'diff -u <(sort a.txt) <(sort c.txt) > diff-report.txt || true' };
      expect(await rwHarness.beforeToolCall(makeCall('ps-rw', rwCmd))).toBeUndefined();
      const rwRes = await rwHarness.shell.tool.execute('ps-rw', rwCmd);
      expect(rwRes.details.exitCode).toBe(0);
      expect(rwRes.details.outputFilePath).toBe(`${ROOT_MAIN}/diff-report.txt`);
      const readTool = createFsReadFileTool(SID_MAIN);
      const readBack = await readTool.execute('read-diff', { path: `${ROOT_MAIN}/diff-report.txt` });
      const diffText = readBack.content[0].type === 'text' ? readBack.content[0].text : '';
      expect(diffText).toContain('+banana');
      expect(diffText).toContain('-mango');

      // 3. /dev/fd/.. 穿越与直接读写 /dev/fd/* 即使在 full 模式下也一律阻断
      for (const badCmd of [
        'cat /dev/fd/..',
        'echo hack > /dev/fd/..',
        'echo hack > /dev/fd/../tmp/pwn.txt',
        'echo hack > /dev/fd/63/../63',
        'echo hack > /dev/fd/63',
        'cat /dev/fd/63',
      ]) {
        expect(
          await rwHarness.beforeToolCall(makeCall(`bad-devfd-${badCmd}`, { command: badCmd })),
          badCmd,
        ).toMatchObject({ block: true });
      }

      // 4. 即使进程替换已惰性挂载 /dev/fd 覆盖层，后续动态拼接 /dev/fd/.. 逃逸至其他会话仍须触发安全违例
      const postMountEscape = {
        command: `diff <(sort a.txt) <(sort b.txt); p="/dev/fd/../workspaces/${SID_OTHER}/secret.txt"; cat "$p" || true`,
      };
      expect(await rwHarness.beforeToolCall(makeCall('ps-post-escape', postMountEscape))).toBeUndefined();
      await expect(rwHarness.shell.tool.execute('ps-post-escape', postMountEscape)).rejects.toThrow(/security violation/i);
    });
  });

  describe('oversized output spill, timeout, AbortSignal, non-zero exit codes, and validation', () => {
    it('spills oversized output to .shell-outputs/<callId>.log, separates readShellSpillOutput from readFileOutput, and allows inspection', async () => {
      const { shell, beforeToolCall } = createHarness('assist', 'denied');
      const args = { command: 'seq 1 5000' };
      const callId = 'spill_call_01';

      expect(await beforeToolCall(makeCall(callId, args))).toBeUndefined();
      const result = await shell.tool.execute(callId, args);
      const expectedSpill = `${shellOutputsDirForSession(SID_MAIN)}/${callId}.log`;

      expect(result.details.exitCode).toBe(0);
      expect(result.details.truncated).toBe(true);
      expect(result.details.spillPath).toBe(expectedSpill);
      expect(result.details.outputFilePath).toBeUndefined();

      const text = result.content[0].type === 'text' ? result.content[0].text : '';
      expect(text).toContain(`Full output saved to: ${expectedSpill}`);
      expect(text).toContain('truncated');

      const toolResultMessage = {
        toolName: TOOL_RUN_SHELL,
        isError: false,
        content: result.content,
        details: result.details,
      };
      expect(readShellSpillOutput(toolResultMessage, SID_MAIN)).toBe(expectedSpill);
      expect(readFileOutput(toolResultMessage, SID_MAIN)).toBeUndefined();

      // 后续只读命令可直接翻阅溢写日志头尾
      const inspectArgs = { command: `head -n 2 "${expectedSpill}" && tail -n 2 "${expectedSpill}"` };
      expect(await beforeToolCall(makeCall('inspect-spill', inspectArgs))).toBeUndefined();
      const inspected = await shell.tool.execute('inspect-spill', inspectArgs);
      expect(inspected.details.exitCode).toBe(0);
      expect(inspected.details.stdout).toBe('1\n2\n4999\n5000\n');

      // 同一命令同时写入用户产物并触发超长输出溢写时，outputFilePath 与 spillPath 严格分离
      const fullHarness = createHarness('full');
      const bothArgs = { command: 'seq 1 5000 | tee big-report.txt' };
      expect(await fullHarness.beforeToolCall(makeCall('spill_and_file', bothArgs))).toBeUndefined();
      const bothRes = await fullHarness.shell.tool.execute('spill_and_file', bothArgs);
      expect(bothRes.details.truncated).toBe(true);
      expect(bothRes.details.outputFilePath).toBe(`${ROOT_MAIN}/big-report.txt`);
      expect(bothRes.details.spillPath).toBe(`${shellOutputsDirForSession(SID_MAIN)}/spill_and_file.log`);
      const bothMsg = { toolName: TOOL_RUN_SHELL, isError: false, content: bothRes.content, details: bothRes.details };
      expect(readFileOutput(bothMsg, SID_MAIN)).toBe(`${ROOT_MAIN}/big-report.txt`);
      expect(readShellSpillOutput(bothMsg, SID_MAIN)).toBe(`${shellOutputsDirForSession(SID_MAIN)}/spill_and_file.log`);

      // 多次覆写/追加不同产物文件时，outputFilePath 指向最后一次写入的文件而非首次插入的文件
      const multiWriteArgs = { command: 'echo v1 > report.md && echo scratch > scratch.txt && echo v2 >> report.md' };
      expect(await fullHarness.beforeToolCall(makeCall('multi_write', multiWriteArgs))).toBeUndefined();
      const multiRes = await fullHarness.shell.tool.execute('multi_write', multiWriteArgs);
      expect(multiRes.details.outputFilePath).toBe(`${ROOT_MAIN}/report.md`);
    });

    it('isolates concurrent readonly and readwrite tool calls in the same session and handles relative sub-cwd traversal', async () => {
      const { shell, beforeToolCall } = createHarness('full');
      const roArgs = { command: 'cd .. && cat a.txt', cwd: 'sub' };
      const rwArgs = { command: 'echo parallel > parallel.csv' };

      expect(await beforeToolCall(makeCall('conc-ro', roArgs))).toBeUndefined();
      expect(await beforeToolCall(makeCall('conc-rw', rwArgs))).toBeUndefined();

      const [roRes, rwRes] = await Promise.all([
        shell.tool.execute('conc-ro', roArgs),
        shell.tool.execute('conc-rw', rwArgs),
      ]);
      expect(roRes.details.exitCode).toBe(0);
      expect(roRes.details.cwd).toBe(`${ROOT_MAIN}/sub`);
      expect(roRes.details.stdout).toContain('zebra');
      expect(rwRes.details.exitCode).toBe(0);
      expect(rwRes.details.outputFilePath).toBe(`${ROOT_MAIN}/parallel.csv`);

      // 从子目录 `cd ../..` 越出工作区根：完全访问下按全局作用域直接执行（工作区外只读）
      expect(await beforeToolCall(makeCall('sub-escape', { command: 'cd ../.. && ls', cwd: 'sub' }))).toBeUndefined();
      const escapeRes = await shell.tool.execute('sub-escape', { command: 'cd ../.. && ls', cwd: 'sub' });
      expect(escapeRes.details.stdout).toContain(SID_MAIN);
    });

    it('returns non-zero exit codes (grep=1, diff=1) as normal tool results without throwing', async () => {
      const { shell, beforeToolCall } = createHarness('assist', 'denied');

      const grepArgs = { command: 'grep NO_SUCH_TOKEN logs.txt' };
      expect(await beforeToolCall(makeCall('nz-grep', grepArgs))).toBeUndefined();
      const grepRes = await shell.tool.execute('nz-grep', grepArgs);
      expect(grepRes.details.exitCode).toBe(1);
      expect(grepRes.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Exit code: 1') });

      const diffArgs = { command: 'diff -u v1.txt v2.txt' };
      expect(await beforeToolCall(makeCall('nz-diff', diffArgs))).toBeUndefined();
      const diffRes = await shell.tool.execute('nz-diff', diffArgs);
      expect(diffRes.details.exitCode).toBe(1);
      expect(diffRes.details.stdout).toContain('-old-value');
      expect(diffRes.details.stdout).toContain('+new-value');
    });

    it('enforces timeoutMs, AbortSignal cancellation, and argument validation', async () => {
      const { shell, beforeToolCall } = createHarness('full');

      // 非法参数（空命令、超 16 KiB、NUL 字节、越界 timeoutMs）在 preflight 阻断
      for (const badArgs of [
        { command: '   ' },
        { command: 'a'.repeat(16 * 1024 + 1) },
        { command: 'echo ok\0' },
        { command: 'echo ok', timeoutMs: 500 },
        { command: 'echo ok', timeoutMs: 30_001 },
        { command: 'echo ok', timeoutMs: 1_500.5 },
        { command: 'echo ok', cwd: 123 },
      ]) {
        expect(await beforeToolCall(makeCall('bad-args', badArgs)), JSON.stringify(badArgs)).toMatchObject({
          block: true,
        });
      }

      // 真实超时终止
      const timeoutArgs = { command: 'sleep 10', timeoutMs: 1_000 };
      expect(await beforeToolCall(makeCall('to-1', timeoutArgs))).toBeUndefined();
      await expect(shell.tool.execute('to-1', timeoutArgs)).rejects.toThrow(/timed out after 1000ms/i);

      // 运行中 AbortSignal 立即中断且不执行后续写语句
      const liveCtrl = new AbortController();
      const abortArgs = { command: 'sleep 10; echo late > late.txt' };
      expect(await beforeToolCall(makeCall('ab-1', abortArgs), liveCtrl.signal)).toBeUndefined();
      const timer = setTimeout(() => liveCtrl.abort(), 40);
      try {
        await expect(shell.tool.execute('ab-1', abortArgs, liveCtrl.signal)).rejects.toMatchObject({
          name: 'AbortError',
        });
      } finally {
        clearTimeout(timer);
      }
      expect(await vfs.exists(`${ROOT_MAIN}/late.txt`)).toBe(false);
    });

    it('exposes CoW changedFiles & undoCheckpoint on run_shell tool results with conflict & force support', async () => {
      const { shell, beforeToolCall } = createHarness('full');

      // 未执行过任何写命令时撤销返回 not_found（不惰性创建 runner）
      expect(await shell.undoCheckpoint('missing-id')).toEqual({ ok: false, reason: 'not_found' });

      // 1. 只读命令不产出 changedFiles 与 undoCheckpointId
      const roArgs = { command: 'grep ERROR logs.txt' };
      expect(await beforeToolCall(makeCall('cow-ro', roArgs))).toBeUndefined();
      const roRes = await shell.tool.execute('cow-ro', roArgs);
      expect(roRes.details.changedFiles).toBeUndefined();
      expect(roRes.details.undoCheckpointId).toBeUndefined();

      // 2. 写命令（新建 + 修改 + 删除）产出 changedFiles 与 undoCheckpointId
      const rwArgs = { command: 'echo created > fresh.txt && sed -i "s/old-value/changed/" v1.txt && rm del1.txt' };
      expect(await beforeToolCall(makeCall('cow-rw1', rwArgs))).toBeUndefined();
      const rwRes = await shell.tool.execute('cow-rw1', rwArgs);
      expect(rwRes.details.changedFiles).toEqual([
        { path: `${ROOT_MAIN}/del1.txt`, kind: 'deleted' },
        { path: `${ROOT_MAIN}/fresh.txt`, kind: 'created' },
        { path: `${ROOT_MAIN}/v1.txt`, kind: 'modified' },
      ]);
      const cp1 = rwRes.details.undoCheckpointId!;
      expect(cp1).toBeTruthy();

      // 3. 后续步骤修改 fresh.txt → 冲突拦截
      const rw2Args = { command: 'echo later >> fresh.txt' };
      expect(await beforeToolCall(makeCall('cow-rw2', rw2Args))).toBeUndefined();
      await shell.tool.execute('cow-rw2', rw2Args);

      const conflict = await shell.undoCheckpoint(cp1);
      expect(conflict).toEqual({
        ok: false,
        reason: 'conflict',
        conflicts: [`${ROOT_MAIN}/fresh.txt`],
      });
      expect(await readText(`${ROOT_MAIN}/fresh.txt`)).toBe('created\nlater\n');

      // 4. force: true 强制还原全部改动
      const forced = await shell.undoCheckpoint(cp1, { force: true });
      expect(forced.ok).toBe(true);
      expect(await vfs.exists(`${ROOT_MAIN}/fresh.txt`)).toBe(false);
      expect(await readText(`${ROOT_MAIN}/v1.txt`)).toBe('line1\nold-value\nline3\n');
      expect(await readText(`${ROOT_MAIN}/del1.txt`)).toBe('delete-me-1\n');
      expect(await shell.undoCheckpoint(cp1)).toEqual({ ok: false, reason: 'already_undone' });

      // 5. reset 与 dispose 清除检查点
      const rw3Args = { command: 'echo keep > after.txt' };
      expect(await beforeToolCall(makeCall('cow-rw3', rw3Args))).toBeUndefined();
      const rw3Res = await shell.tool.execute('cow-rw3', rw3Args);
      shell.reset();
      expect(await shell.undoCheckpoint(rw3Res.details.undoCheckpointId!)).toEqual({
        ok: false,
        reason: 'not_found',
      });
    });

    it('runs office2txt, pdf2txt, and emit end-to-end under assist readonly with boundary blocks and emit priority', async () => {
      await vfs.writeFile(`${ROOT_MAIN}/sales.xlsx`, new Uint8Array([1, 2, 3]));
      await vfs.writeFile(`${ROOT_MAIN}/paper.pdf`, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
      await vfs.writeFile(`${ROOT_MAIN}/report.csv`, 'region,total\neast,300\n');

      const extractor: ShellDocumentExtractor = {
        extractOfficeText: vi.fn(async () => '华东区\tA\t120\n华北区\tB\t80\n华东区\tC\t180'),
        extractPdfText: vi.fn(async (_path, opts) => `## Page 1\nbenchmark 98 (${opts?.pageRange ?? 'all'})`),
      };

      const { shell, requestDecision, beforeToolCall } = createHarness(
        'assist',
        'once',
        SID_MAIN,
        undefined,
        extractor,
      );

      // 1. office2txt 与 pdf2txt 与 emit 全部在 assist 模式下免弹窗只读执行
      const officeArgs = {
        command: 'office2txt sales.xlsx | grep "华东区" | awk -F\'\t\' \'{sum+=$3} END{print sum}\'',
      };
      expect(await beforeToolCall(makeCall('p12-office', officeArgs))).toBeUndefined();
      const officeRes = await shell.tool.execute('p12-office', officeArgs);
      expect(officeRes.details.exitCode).toBe(0);
      expect(officeRes.details.stdout.trim()).toBe('300');

      const pdfArgs = { command: 'pdf2txt -p 1-2 paper.pdf | grep "benchmark"' };
      expect(await beforeToolCall(makeCall('p12-pdf', pdfArgs))).toBeUndefined();
      const pdfRes = await shell.tool.execute('p12-pdf', pdfArgs);
      expect(pdfRes.details.exitCode).toBe(0);
      expect(pdfRes.details.stdout.trim()).toBe('benchmark 98 (1-2)');

      const emitArgs = { command: 'emit report.csv' };
      expect(await beforeToolCall(makeCall('p12-emit', emitArgs))).toBeUndefined();
      const emitRes = await shell.tool.execute('p12-emit', emitArgs);
      expect(emitRes.details.exitCode).toBe(0);
      expect(emitRes.details.outputFilePath).toBe(`${ROOT_MAIN}/report.csv`);
      expect(readFileOutput({
        toolName: TOOL_RUN_SHELL,
        isError: false,
        content: emitRes.content,
        details: emitRes.details,
      }, SID_MAIN)).toBe(`${ROOT_MAIN}/report.csv`);
      expect(requestDecision).not.toHaveBeenCalled();

      // 2. 读取工作区以外属于「查看」类：assist 下自动放行（本用例只过门禁，不执行）
      for (const badCmd of [
        `office2txt "${PROTECTED_SKILL}"`,
        'pdf2txt -p 1-2 ../../other/a.pdf',
        'emit ../secret.txt',
      ]) {
        const gated = await beforeToolCall(makeCall(`p12-block-${badCmd}`, { command: badCmd }));
        expect(gated, badCmd).toBeUndefined();
      }
      expect(requestDecision).not.toHaveBeenCalled();

      // 3. 写文件 + emit 置顶指定产物（assist 下工作区写入自动放行）
      const writeEmitArgs = { command: 'echo "a,b" > final.csv && echo "tmp" > temp.txt && emit final.csv' };
      expect(await beforeToolCall(makeCall('p12-write-emit', writeEmitArgs))).toBeUndefined();
      expect(requestDecision).not.toHaveBeenCalled();
      const writeEmitRes = await shell.tool.execute('p12-write-emit', writeEmitArgs);
      expect(writeEmitRes.details.outputFilePath).toBe(`${ROOT_MAIN}/final.csv`);
    });

    it('keeps persisted cwd & export env consistent across classification, approval title, execution, fallback, and reset', async () => {
      const { shell, requestDecision, beforeToolCall } = createHarness('assist', 'once');

      expect(shell.getExistingRunner()).toBeNull();

      // 1. cd sub && export REGION=east 在 assist 模式下零弹窗完成并持久化上下文
      const step1 = { command: 'cd sub && export REGION=east' };
      expect(await beforeToolCall(makeCall('p14-1', step1))).toBeUndefined();
      const res1 = await shell.tool.execute('p14-1', step1);
      expect(res1.details.exitCode).toBe(0);
      expect(requestDecision).not.toHaveBeenCalled();
      expect(shell.getExistingRunner()?.getState()).toEqual({
        workspaceRoot: ROOT_MAIN,
        cwd: `${ROOT_MAIN}/sub`,
        relativeCwd: 'sub',
        envKeys: ['REGION'],
      });

      // 2. 后续省略 cwd 的调用以持久化 sub 作为分类、执行与 details.cwd 基准（../a.txt 合法，../../escape.txt 阻断）
      const step2 = { command: 'printf "%s|%s|%s" "$(pwd)" "$REGION" "$(head -n 1 ../a.txt)"' };
      expect(await beforeToolCall(makeCall('p14-2', step2))).toBeUndefined();
      const res2 = await shell.tool.execute('p14-2', step2);
      expect(res2.details.cwd).toBe(`${ROOT_MAIN}/sub`);
      expect(res2.details.stdout).toBe(`${ROOT_MAIN}/sub|east|zebra`);

      const escapeFromSub = await beforeToolCall(makeCall('p14-escape', { command: 'cat ../../escape.txt' }));
      expect(escapeFromSub).toBeUndefined();
      // 读取工作区以外属于「查看」类，assist 下不弹窗
      expect(requestDecision).not.toHaveBeenCalled();

      // 3. 在 ask 模式下验证审批标题直接展示持久化子目录（.../sub），与执行和 details.cwd 完全一致
      const askHarness = createHarness('ask', 'once');
      expect(await askHarness.beforeToolCall(makeCall('ask-cd', { command: 'cd sub' }))).toBeUndefined();
      await askHarness.shell.tool.execute('ask-cd', { command: 'cd sub' });
      // 只读命令不弹卡，用带写入的命令触发审批卡以核验标题
      const askLs = { command: 'ls && touch ls-probe.txt' };
      expect(await askHarness.beforeToolCall(makeCall('ask-ls', askLs))).toBeUndefined();
      const secondReq = askHarness.requestDecision.mock.calls[0][0];
      expect(secondReq.title).toContain(`${ROOT_MAIN}/sub`);
      const askLsRes = await askHarness.shell.tool.execute('ask-ls', askLs);
      expect(askLsRes.details.cwd).toBe(`${ROOT_MAIN}/sub`);

      // 4. 外部删除持久化子目录后，下一次调用的分类、审批标题、执行与 details.cwd 自动回退到 workspaceRoot
      await removeTreeSafely(`${ROOT_MAIN}/sub`);
      const askFallback = { command: 'pwd && touch fallback-probe.txt' };
      expect(await askHarness.beforeToolCall(makeCall('ask-fallback', askFallback))).toBeUndefined();
      const thirdReq = askHarness.requestDecision.mock.calls[1][0];
      expect(thirdReq.title).toContain(ROOT_MAIN);
      expect(thirdReq.title).not.toContain(`${ROOT_MAIN}/sub`);
      const fallbackRes = await askHarness.shell.tool.execute('ask-fallback', askFallback);
      expect(fallbackRes.details.cwd).toBe(ROOT_MAIN);
      expect(fallbackRes.details.stdout.trim()).toBe(ROOT_MAIN);

      // 5. reset() 清空 cwd、envKeys 与 /tmp，同时使挂起审批立即失效
      expect(await beforeToolCall(makeCall('p14-pending', { command: 'echo "$REGION"' }))).toBeUndefined();
      shell.reset();
      expect(shell.getExistingRunner()?.getState()).toEqual({
        workspaceRoot: ROOT_MAIN,
        cwd: ROOT_MAIN,
        relativeCwd: '',
        envKeys: [],
      });
      await expect(
        shell.tool.execute('p14-pending', { command: 'echo "$REGION"' }),
      ).rejects.toThrow(/not been approved/i);
    });
  });

  describe('unattended scheduled & URL task run_shell integration', () => {
    const reply = (text: string): AssistantMessage => ({
      role: 'assistant',
      timestamp: Date.now(),
      api: 'openai-completions',
      provider: 'test',
      model: 'test-model',
      stopReason: 'stop',
      content: [{ type: 'text', text }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });

    /** 模拟 Agent 单次调用 `run_shell` 并按 pi-agent-core 契约产出 ToolResultMessage。 */
    async function invokeToolThroughGate(
      harness: ReturnType<typeof createHarness>,
      callId: string,
      args: { command: string; cwd?: string },
    ): Promise<ToolResultMessage> {
      const preflight = await harness.beforeToolCall(makeCall(callId, args));
      if (preflight?.block) {
        return {
          role: 'toolResult',
          toolCallId: callId,
          toolName: TOOL_RUN_SHELL,
          content: [{ type: 'text', text: preflight.reason ?? 'Blocked' }],
          isError: true,
          timestamp: Date.now(),
        };
      }
      try {
        const result = await harness.shell.tool.execute(callId, args);
        return {
          role: 'toolResult',
          toolCallId: callId,
          toolName: TOOL_RUN_SHELL,
          content: result.content,
          details: JSON.parse(JSON.stringify(result.details)),
          isError: false,
          timestamp: Date.now(),
        };
      } catch (error) {
        return {
          role: 'toolResult',
          toolCallId: callId,
          toolName: TOOL_RUN_SHELL,
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          isError: true,
          timestamp: Date.now(),
        };
      }
    }

    afterEach(async () => {
      await Promise.all(taskDb.tables.map((table) => table.clear()));
      vi.restoreAllMocks();
    });

    it('declares run_shell (while excluding ask_user) for active unattended task sessions', async () => {
      const discover = vi.spyOn(getMCPManager(), 'getAllTools').mockResolvedValue([]);
      const translate = vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation((key) => key);
      const runId = 'task-run-shell-declaration';
      try {
        await taskDb.runs.add({
          id: runId,
          taskId: 'task-1',
          sessionId: SID_MAIN,
          name: 'Daily Diff Task',
          startedAt: Date.now(),
          status: 'running',
          trigger: 'schedule',
          approvalPolicy: 'assist',
          model: { provider: 'openai', modelId: 'test-model' },
        });
        const { tools, ctx } = await createSessionTools(SID_MAIN);
        cleanups.push(() => ctx.dispose());
        const names = tools.map((item) => item.name);
        expect(names).toContain(TOOL_RUN_SHELL);
        expect(names).not.toContain(TOOL_ASK_USER);
      } finally {
        discover.mockRestore();
        translate.mockRestore();
      }
    });

    it('assist policy: readonly diff (exitCode 1) / jq / grep / office2txt / pdf2txt run unattended and succeed through runResult()', async () => {
      await vfs.writeFile(`${ROOT_MAIN}/prev.md`, '# Pricing\nPlan A: $10\n');
      await vfs.writeFile(`${ROOT_MAIN}/curr.md`, '# Pricing\nPlan A: $12\n');
      await vfs.writeFile(`${ROOT_MAIN}/sheet.xlsx`, new Uint8Array([1, 2, 3]));
      await vfs.writeFile(`${ROOT_MAIN}/doc.pdf`, new Uint8Array([0x25, 0x50, 0x44, 0x46]));

      const extractor: ShellDocumentExtractor = {
        extractOfficeText: vi.fn(async () => 'item\tprice\nPlan A\t12'),
        extractPdfText: vi.fn(async () => '## Page 1\nRelease notes v2'),
      };
      const harness = createHarness('assist', 'denied', SID_MAIN, undefined, extractor);

      const diffResult = await invokeToolThroughGate(harness, 'task-diff', { command: 'diff -u prev.md curr.md' });
      const jqResult = await invokeToolThroughGate(harness, 'task-jq', { command: 'jq -r ".items[0].name" items.json' });
      const officeResult = await invokeToolThroughGate(harness, 'task-office', { command: 'office2txt sheet.xlsx | grep "Plan A"' });
      const pdfResult = await invokeToolThroughGate(harness, 'task-pdf', { command: 'pdf2txt doc.pdf | grep "v2"' });

      expect(harness.requestDecision).not.toHaveBeenCalled();
      expect(diffResult.isError).toBe(false);
      expect((diffResult.details as { exitCode?: number }).exitCode).toBe(1);
      expect((diffResult.content[0] as { text: string }).text).toContain('+Plan A: $12');
      expect(jqResult.isError).toBe(false);
      expect(officeResult.isError).toBe(false);
      expect(pdfResult.isError).toBe(false);

      const messages: AgentMessage[] = [
        diffResult,
        jqResult,
        officeResult,
        pdfResult,
        reply('Detected price increase from $10 to $12.'),
      ];
      expect(runResult(messages)).toBe('Detected price increase from $10 to $12.');
    });

    it('ask policy: workspace-write run_shell pauses for task approval, proceeds on once, and fails runResult on denied', async () => {
      const approveHarness = createHarness('ask', 'once');
      const approvedWrite = await invokeToolThroughGate(approveHarness, 'task-wr-ok', {
        command: 'echo updated > out.txt',
      });
      expect(approveHarness.requestDecision).toHaveBeenCalledTimes(1);
      expect(approveHarness.requestDecision.mock.calls[0][0].permissions).toEqual(['shell.write']);
      expect(approvedWrite.isError).toBe(false);
      expect(await readText(`${ROOT_MAIN}/out.txt`)).toBe('updated\n');
      expect(runResult([approvedWrite, reply('Saved out.txt.')])).toBe('Saved out.txt.');

      const denyHarness = createHarness('ask', 'denied');
      const deniedWrite = await invokeToolThroughGate(denyHarness, 'task-wr-deny', {
        command: 'echo blocked > out-denied.txt',
      });
      expect(denyHarness.requestDecision).toHaveBeenCalledTimes(1);
      expect(deniedWrite.isError).toBe(true);
      expect(await vfs.exists(`${ROOT_MAIN}/out-denied.txt`)).toBe(false);
      expect(() => runResult([deniedWrite, reply('Could not write.')])).toThrow(/denied permission/i);
    });

    it('ask policy: readonly run_shell runs unattended without approval under hard readonly VFS lock', async () => {
      const harness = createHarness('ask', 'once');
      const roResult = await invokeToolThroughGate(harness, 'task-ask-ro', {
        command: 'diff -u v1.txt v2.txt',
      });
      expect(harness.requestDecision).not.toHaveBeenCalled();
      expect(roResult.isError).toBe(false);
      expect(roResult.details).toMatchObject({ exitCode: 1 });
      expect((roResult.details as { changedFiles?: unknown }).changedFiles).toBeUndefined();
      expect((roResult.details as { undoCheckpointId?: unknown }).undoCheckpointId).toBeUndefined();
      expect(runResult([roResult, reply('Diff checked.')])).toBe('Diff checked.');

      // 只读命令属于「查看」类：即使用户倾向拒绝，也不会弹卡，任务照常完成
      const deniedHarness = createHarness('ask', 'denied');
      const deniedRo = await invokeToolThroughGate(deniedHarness, 'task-ask-ro-deny', {
        command: 'grep ERROR logs.txt',
      });
      expect(deniedHarness.requestDecision).not.toHaveBeenCalled();
      expect(deniedRo.isError).toBe(false);

      // 在只读硬锁（含严格只读设置）下，任何写操作都会被阻断且工作区零改动
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: true });
      const blockedUnderStrict = await invokeToolThroughGate(harness, 'task-ask-write-blocked', {
        command: 'echo hack > strict-blocked.txt',
      });
      expect(blockedUnderStrict.isError).toBe(true);
      expect(await vfs.exists(`${ROOT_MAIN}/strict-blocked.txt`)).toBe(false);
    });

    it('full policy: allows unattended readonly, workspace-write and outside-workspace access while blocking system directory removal', async () => {
      const harness = createHarness('full', 'denied');

      const roResult = await invokeToolThroughGate(harness, 'task-full-ro', {
        command: 'diff -u v1.txt v2.txt',
      });
      const rwResult = await invokeToolThroughGate(harness, 'task-full-rw', {
        command: 'echo full-ok > full-out.txt',
      });
      expect(harness.requestDecision).not.toHaveBeenCalled();
      expect(roResult.isError).toBe(false);
      expect(rwResult.isError).toBe(false);
      expect(await readText(`${ROOT_MAIN}/full-out.txt`)).toBe('full-ok\n');
      expect(runResult([roResult, rwResult, reply('Completed unattended.')])).toBe('Completed unattended.');

      const protectedAttempt = await invokeToolThroughGate(harness, 'task-full-protected', {
        command: `cat "${PROTECTED_MEMORY}"`,
      });
      const crossSessionAttempt = await invokeToolThroughGate(harness, 'task-full-cross', {
        command: `cat "${ROOT_OTHER}/secret.txt"`,
      });
      const systemRemoval = await invokeToolThroughGate(harness, 'task-full-system', {
        command: 'rm -rf ~/.cebian/memories',
      });
      expect(harness.requestDecision).not.toHaveBeenCalled();
      expect(protectedAttempt.isError).toBe(false);
      expect(crossSessionAttempt.isError).toBe(false);
      expect(systemRemoval.isError).toBe(true);
      expect(await readText(PROTECTED_MEMORY)).toBe('protected-memory\n');
      expect(() => runResult([systemRemoval, reply('Failed.')])).toThrow(/System directory/i);
    });
  });
});
