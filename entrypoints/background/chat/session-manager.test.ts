// prompt() 里录制 HAR 的落盘时机：被拒绝的提交不写，写了但没发出去的要删掉。
// agent 会话用最小假对象顶替（只覆盖 prompt() 这条路径读到的字段），工作目录走真实 VFS。
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ApprovalPolicy } from '@/lib/agent/approval-policy';
import type { RecordingAttachment } from '@/lib/agent/attachments';
import type { QueuedPrompt } from '@/lib/ipc/protocol';
import { quoteToken } from '@/lib/agent/quote-tokens';
import { t } from '@/lib/i18n';
import { vfs } from '@/lib/persistence/vfs';
import { taskDb } from '@/lib/persistence/task-db';
import { createSessionTools } from '@/lib/tools';
import { TOOL_ASK_USER, TOOL_MCP_SETUP, TOOL_RUN_SHELL } from '@/lib/tools/names';
import { virtualShellSettings } from '@/lib/persistence/storage';
import { getMCPManager } from '@/lib/mcp/manager';
import { requestPreamble } from '../agent/factory';
import { RUN_SHELL_NOTE } from '../agent/system-prompt';
import { chatClientHandlers } from './client-handlers';
import { sessionManager } from './session-manager';
import { appendSessionMessage, sessionStore } from './session-store';
import { addViewing, clearViewing } from './viewers';
import { composeSystemPrompt, composeUserMessage } from '../agent/prompt-composer';

vi.mock('../agent/prompt-composer', () => ({
  composeUserMessage: vi.fn(async (text: string) => text),
  composeSystemPrompt: vi.fn(async () => 'system'),
}));

const SID = '00000000-0000-4000-8000-0000000000aa';
const HAR_FILE = `/workspaces/${SID}/recordings/recording-x.har`;

const recording = (): RecordingAttachment => ({
  type: 'recording',
  name: 'recording-x.json',
  sizeBytes: 2,
  eventCount: 1,
  durationMs: 100,
  json: '{}',
  networkCount: 1,
  har: { name: 'recording-x.har', json: '{"log":{}}' },
});

type FakeSession = ReturnType<typeof fakeSession>;
function fakeSession(phase: 'idle' | 'running' | 'preparing', isStreaming = false) {
  const session = {
    sessionId: SID,
    sessionCreated: true,
    approvalPolicy: 'ask' as ApprovalPolicy,
    phase: phase as string,
    compactingInTurn: false,
    modelKey: 'p/m',
    preamble: { systemPrompt: '', tools: [] },
    agent: {
      state: { model: { contextWindow: 100_000 }, thinkingLevel: 'off', messages: [], isStreaming },
      // 与 pi-agent-core 一致：调用时同步读当前的进行中状态
      prompt: vi.fn(() => {
        if (session.agent.state.isStreaming) return Promise.reject(new Error('Agent is already processing a prompt.'));
        return Promise.resolve();
      }),
      steer: vi.fn(),
      abort: vi.fn(),
      waitForIdle: vi.fn(async () => {}),
      peekQueuedMessages: vi.fn(() => []),
      clearSteeringQueue: vi.fn(),
    },
    toolCtx: { hasPending: () => false, cancelAll: vi.fn(), dispose: vi.fn(), mcpSetup: { prepare: vi.fn() } },
    permissionBridge: { getPending: vi.fn<() => object | null>(() => null), cancel: vi.fn() },
    unsubscribeAgent: vi.fn(),
  };
  return session;
}

// prompt() 里用到的私有成员
const internals = sessionManager as unknown as {
  sessions: Map<string, FakeSession>;
  selectionTurns: Map<string, unknown>;
  pendingStarts: Map<string, unknown>;
  getOrCreateAgent: () => Promise<FakeSession>;
  currentCompactionDecision: () => { kind: 'compact'; plan: { messages: [] } };
  summarizeForPlan: (...args: unknown[]) => Promise<unknown>;
  annotate: (_session: FakeSession, messages: unknown[]) => unknown[];
  updateKeepAlive: () => void;
  flushTree: () => Promise<void>;
  getBranchInfo: () => Promise<undefined>;
  dispatchQueued: (sessionId: string, prompt: QueuedPrompt) => Promise<void>;
};

function install(session: FakeSession): void {
  internals.sessions.set(SID, session);
  vi.spyOn(internals, 'getOrCreateAgent').mockResolvedValue(session);
}

beforeEach(async () => {
  fakeBrowser.reset();
  await vfs.rm(`/workspaces/${SID}`, { recursive: true, force: true });
  vi.spyOn(sessionStore, 'loadMeta').mockResolvedValue({ id: SID } as Awaited<ReturnType<typeof sessionStore.loadMeta>>);
});

afterEach(() => {
  internals.sessions.delete(SID);
  for (const item of sessionManager.getQueueState(SID).queue) sessionManager.removeQueued(SID, item.id);
  vi.restoreAllMocks();
});

describe('persisted chat source and deletion', () => {
  const answer = (text: string, toolId?: string): AssistantMessage => ({
    role: 'assistant', timestamp: 2, provider: 'openai', api: 'openai-completions', model: 'old-model',
    content: [
      { type: 'text', text },
      ...(toolId ? [{ type: 'toolCall' as const, id: toolId, name: 'write', arguments: {} }] : []),
    ],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: toolId ? 'toolUse' : 'stop',
  });

  async function versionedSession() {
    await sessionStore.createWithMessages({
      id: SID, title: 'Older chat', model: 'old-model', provider: '', thinkingLevel: 'off', userInstructions: '',
    }, [{ role: 'user', content: 'Question', timestamp: 1 }]);
    const loaded = (await sessionStore.open(SID))!;
    const question = loaded.entryIds[0];
    const old = await appendSessionMessage(loaded.tree, answer('Original response'));
    await loaded.tree.moveLane('main', question);
    return { tree: loaded.tree, old };
  }

  it('opens the first surviving anchor in its exact version even when the current version has a later anchor', async () => {
    try {
      const { tree, old } = await versionedSession();
      const current = await appendSessionMessage(tree, answer('Latest response'));
      await expect(sessionManager.revealSource(SID, ['deleted-anchor', old, current]))
        .resolves.toEqual({ status: 'found', entryId: old });
      expect((await sessionStore.open(SID))?.entryIds[1]).toBe(old);
      await expect(sessionManager.revealSource(SID, ['missing-anchor'])).resolves.toEqual({ status: 'missing' });
      expect((await sessionStore.open(SID))?.entryIds[1]).toBe(old);
    } finally {
      await sessionStore.delete(SID);
    }
  });

  it('removes a final reply’s preceding tool rounds while retaining shared tools, alternate versions, and other turns', async () => {
    const output = `/workspaces/${SID}/selected.txt`;
    const user = (content: string) => ({ role: 'user' as const, content, timestamp: 1 });
    const receipt = (toolCallId: string, text: string) => ({
      role: 'toolResult' as const, toolCallId, toolName: 'write',
      content: [{ type: 'text' as const, text }], isError: false, timestamp: 3,
    });
    try {
      await sessionStore.createWithMessages({
        id: SID, title: 'Versioned tool replies', model: 'old-model', provider: '', thinkingLevel: 'off', userInstructions: '',
      }, [user('Earlier question'), answer('Earlier tool', 'reused'), receipt('reused', 'Earlier output'), answer('Earlier answer')]);
      const { tree, entryIds: earlier } = (await sessionStore.open(SID))!;
      const question = await appendSessionMessage(tree, user('Current question'));
      const sharedAction = await appendSessionMessage(tree, answer('Shared tool', 'shared'));
      const sharedResult = await appendSessionMessage(tree, receipt('shared', 'Shared output'));
      const alternateAction = await appendSessionMessage(tree, answer('Alternate tool', 'reused'));
      const alternateResult = await appendSessionMessage(tree, receipt('reused', 'Alternate output'));
      const alternate = await appendSessionMessage(tree, answer('Alternate final reply'));
      await tree.moveLane('main', sharedResult);
      const chosenAction = await appendSessionMessage(tree, answer('Selected tool', 'reused'));
      const chosenResult = await appendSessionMessage(tree, receipt('reused', 'Selected output'));
      const secondAction = await appendSessionMessage(tree, answer('Selected second tool', 'second'));
      const secondResult = await appendSessionMessage(tree, receipt('second', 'Selected second output'));
      const chosen = await appendSessionMessage(tree, answer('Selected final reply'));
      const later = await appendSessionMessage(tree, user('Later question'));
      const laterAction = await appendSessionMessage(tree, answer('Later tool', 'reused'));
      const laterResult = await appendSessionMessage(tree, receipt('reused', 'Later output'));
      await vfs.mkdir(`/workspaces/${SID}`, { recursive: true });
      await vfs.writeFile(output, 'preserved file');

      await expect(sessionManager.deleteMessage(SID, chosen)).resolves.toBe(true);
      const opened = (await sessionStore.open(SID))!;
      const common = [...earlier, question, sharedAction, sharedResult];
      expect(opened.entryIds).toEqual([...common, alternateAction, alternateResult, alternate]);
      for (const removed of [chosenAction, chosenResult, secondAction, secondResult, chosen]) {
        expect(await opened.tree.getEntry(removed)).toBeUndefined();
      }
      await expect(sessionManager.revealSource(SID, [later])).resolves.toEqual({ status: 'found', entryId: later });
      expect((await sessionStore.open(SID))?.entryIds).toEqual([...common, later, laterAction, laterResult]);
      expect(await vfs.readFile(output, 'utf8')).toBe('preserved file');
    } finally {
      await sessionStore.delete(SID);
    }
  });

  it('refuses deletion during a run, then removes only the chosen version and its results while retaining its output file and later messages', async () => {
    const output = `/workspaces/${SID}/report.txt`;
    try {
      const { tree, old } = await versionedSession();
      const chosen = await appendSessionMessage(tree, answer('Sensitive reply', 'output'));
      const result = await appendSessionMessage(tree, {
        role: 'toolResult', toolCallId: 'output', toolName: 'write', content: [{ type: 'text', text: 'Sensitive result' }],
        isError: false, timestamp: 3,
      });
      const later = await appendSessionMessage(tree, answer('Later message'));
      await vfs.mkdir(`/workspaces/${SID}`, { recursive: true });
      await vfs.writeFile(output, 'file contents');
      const session = Object.assign(fakeSession('running'), { tree, treeChain: Promise.resolve() });
      internals.sessions.set(SID, session);
      await expect(sessionManager.deleteMessage(SID, chosen)).resolves.toBe(false);
      expect((await sessionStore.open(SID))?.entryIds).toContain(chosen);
      internals.sessions.delete(SID);
      await expect(sessionManager.deleteMessage(SID, chosen)).resolves.toBe(true);
      const reopened = (await sessionStore.open(SID))!;
      expect(reopened.entryIds[1]).toBe(old);
      expect(await reopened.tree.getEntry(chosen)).toBeUndefined();
      expect(await reopened.tree.getEntry(result)).toBeUndefined();
      expect(JSON.stringify(await reopened.tree.getLog())).not.toContain('Sensitive');
      await expect(sessionManager.revealSource(SID, [chosen, later])).resolves.toEqual({ status: 'found', entryId: later });
      expect((await sessionStore.open(SID))?.entryIds.slice(1)).toEqual([later]);
      expect(await vfs.readFile(output, 'utf8')).toBe('file contents');
    } finally {
      await sessionStore.delete(SID);
    }
  });
});

it('dispatches a cold selection follow-up without projecting the transcript again for the existence check', async () => {
  await sessionStore.createWithMessages({
    id: SID, title: 'Selection', model: 'm', provider: 'p', thinkingLevel: 'off', userInstructions: '',
  }, [{ role: 'user', content: quoteToken('passage') + '\n\nFirst question', timestamp: 1 }]);
  vi.mocked(sessionStore.loadMeta).mockRestore();
  const session = Object.assign(fakeSession('idle'), { thinkingLevel: 'off' });
  vi.spyOn(internals, 'getOrCreateAgent').mockImplementation(async () => {
    internals.sessions.set(SID, session);
    return session;
  });
  const firstEvent = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const load = sessionStore.load.bind(sessionStore);
  const reads = vi.spyOn(sessionStore, 'load').mockImplementation(async id => {
    if (reads.mock.calls.length > 1) {
      firstEvent.resolve('redundant history read');
      await release.promise;
    }
    return load(id);
  });
  session.agent.prompt.mockImplementation(async () => {
    firstEvent.resolve('agent prompt');
    Object.assign(session.agent.state, { messages: [
      { role: 'assistant', content: [{ type: 'text', text: 'Second answer' }], stopReason: 'stop' },
    ] });
  });
  const onDelta = vi.fn();
  const turn = sessionManager.runSelectionTurn(SID, 'passage', 'Second question', false, undefined,
    'Selection prompt', new AbortController().signal, onDelta);
  try {
    expect(await Promise.race([firstEvent.promise, turn])).toBe('agent prompt');
    expect(reads).toHaveBeenCalledOnce();
    await turn;
    expect(session.agent.prompt.mock.calls[0]).toEqual([expect.stringContaining('Second question'), undefined]);
    expect(onDelta).toHaveBeenCalledWith('Second answer');
  } finally {
    release.resolve();
    try { await turn; } finally { await sessionStore.delete(SID); }
  }
});

it('sends a follow-up with ordinary context and restores ask_user on the same warm task session', async () => {
  const id = crypto.randomUUID();
  try {
    await taskDb.runs.add({ id, sessionId: SID, taskId: 'task', name: 'Scheduled', startedAt: 1,
      status: 'running', trigger: 'schedule', approvalPolicy: 'ask', model: { provider: 'p', modelId: 'm' } });
    const { ctx } = await createSessionTools(SID, false);
    expect(ctx.getInteractiveTools().map(tool => tool.name)).not.toContain(TOOL_ASK_USER);
    expect(ctx.getInteractiveTools().map(tool => tool.name)).not.toContain(TOOL_MCP_SETUP);
    const session = Object.assign(fakeSession('idle'), { toolCtx: ctx });
    install(session);
    await taskDb.runs.update(id, { status: 'success', endedAt: 2, result: 'Original result' });
    expect(await sessionManager.prompt(SID, 'Follow-up')).toBe(true);
    expect(session.agent.prompt).toHaveBeenCalledOnce();
    expect(vi.mocked(composeUserMessage).mock.calls.at(-1)?.at(-1)).toBe(true);
    expect(session.preamble.tools).toContainEqual(expect.objectContaining({ name: TOOL_ASK_USER }));
    expect((await createSessionTools(SID, false)).ctx.getInteractiveTools()).toContainEqual(expect.objectContaining({ name: TOOL_ASK_USER }));
    expect(await taskDb.runs.get(id)).toMatchObject({ status: 'success', endedAt: 2, result: 'Original result' });
  } finally {
    await taskDb.runs.delete(id);
  }
});

describe('prompt() 与录制 HAR', () => {
  it('acknowledges a submitted prompt while pre-turn compaction is still pending', async () => {
    const session = fakeSession('idle');
    install(session);
    vi.spyOn(internals, 'currentCompactionDecision').mockReturnValue({ kind: 'compact', plan: { messages: [] } });
    vi.spyOn(internals, 'annotate').mockImplementation((_, messages) => messages);
    vi.spyOn(internals, 'updateKeepAlive').mockImplementation(() => {});
    const summary = Promise.withResolvers<null>();
    const summarize = vi.spyOn(internals, 'summarizeForPlan').mockReturnValue(summary.promise);
    const accepted = vi.fn();
    const run = sessionManager.prompt(SID, 'draft that should clear', [], undefined, undefined, undefined, undefined, accepted);
    try {
      await vi.waitFor(() => expect(summarize).toHaveBeenCalledOnce());
      expect(accepted).toHaveBeenCalledOnce();
      expect(session.agent.prompt).not.toHaveBeenCalled();
    } finally {
      summary.resolve(null);
      await run;
    }
    expect(accepted).toHaveBeenCalledOnce();
    expect(session.agent.prompt).toHaveBeenCalledOnce();
  });

  it('正常发出：HAR 写进工作目录，消息里带相对路径', async () => {
    const session = fakeSession('idle');
    install(session);
    await sessionManager.prompt(SID, 'hi', [recording()]);
    expect(await vfs.exists(HAR_FILE)).toBe(true);
    const [, sent] = vi.mocked(composeUserMessage).mock.calls.at(-1)!;
    expect(sent[0]).toMatchObject({ harPath: 'recordings/recording-x.har' });
    expect(sent[0]).not.toHaveProperty('har');
    expect(session.agent.prompt).toHaveBeenCalledOnce();
  });

  it('会话正忙（重试准备中）时提交被丢弃，不写 HAR', async () => {
    install(fakeSession('preparing'));
    await sessionManager.prompt(SID, 'hi', [recording()]);
    expect(await vfs.exists(`/workspaces/${SID}`)).toBe(false);
  });

  it('写完之后被取消：HAR 被删掉，不派发', async () => {
    const session = fakeSession('idle');
    install(session);
    // 模拟 cancel() 在组装系统提示词期间落地（idle 拆除分支把会话移出表）
    vi.mocked(composeSystemPrompt).mockImplementationOnce(async () => {
      internals.sessions.delete(SID);
      return 'system';
    });
    await sessionManager.prompt(SID, 'hi', [recording()]);
    expect(await vfs.exists(HAR_FILE)).toBe(false);
    expect(session.agent.prompt).not.toHaveBeenCalled();
  });

  it('撞上进行中的一轮（过期 IPC）：prompt 照旧报错，HAR 被删掉', async () => {
    install(fakeSession('running', true));
    await expect(sessionManager.prompt(SID, 'hi', [recording()])).rejects.toThrow(/already processing/);
    expect(await vfs.exists(HAR_FILE)).toBe(false);
  });

  it('同一份录制重复提交、后一次撞上进行中的一轮：只删后一次的文件，前一条消息的 HAR 保留', async () => {
    const session = fakeSession('idle');
    install(session);
    await sessionManager.prompt(SID, 'hi', [recording()]);
    session.phase = 'running';
    session.agent.state.isStreaming = true;
    await expect(sessionManager.prompt(SID, 'hi', [recording()])).rejects.toThrow(/already processing/);
    expect(await vfs.exists(HAR_FILE)).toBe(true);
    expect(await vfs.readdir(`/workspaces/${SID}/recordings`)).toEqual(['recording-x.har']);
  });

  it('写入之后的步骤抛错：HAR 被删掉，错误照常抛出', async () => {
    install(fakeSession('idle'));
    vi.mocked(composeSystemPrompt).mockRejectedValueOnce(new Error('boom'));
    await expect(sessionManager.prompt(SID, 'hi', [recording()])).rejects.toThrow('boom');
    expect(await vfs.exists(HAR_FILE)).toBe(false);
  });

  it('写入期间会话被删除：重建出来的工作目录一并删掉', async () => {
    vi.mocked(sessionStore.loadMeta).mockResolvedValue(undefined);
    install(fakeSession('idle'));
    vi.mocked(composeSystemPrompt).mockImplementationOnce(async () => {
      internals.sessions.delete(SID);
      return 'system';
    });
    await sessionManager.prompt(SID, 'hi', [recording()]);
    expect(await vfs.exists(`/workspaces/${SID}`)).toBe(false);
  });
});

it('sends a private MCP setup instruction to the model without the user’s pasted configuration', async () => {
  const session = fakeSession('idle');
  install(session);
  vi.spyOn(fakeBrowser.i18n, 'getMessage').mockReturnValue('Preview my MCP configuration.');
  const source = 'Configure this MCP\n```json\n{"url":"https://test.example/mcp","token":"private-fixture"}\n```';
  expect(await sessionManager.prompt(SID, source)).toBe(true);
  expect(session.agent.prompt).toHaveBeenCalledOnce();
  expect(JSON.stringify(session.agent.prompt.mock.calls)).not.toMatch(/private-fixture|test\.example/);
  expect(session.toolCtx.mcpSetup.prepare).toHaveBeenCalledWith({ kind: 'text', text: source }, expect.any(String));
});


describe('approval policy on public prompt operations', () => {
  it('keeps a follow-up with a different policy queued and applies its snapshot when sent', async () => {
    const session = fakeSession('running', true);
    install(session);
    await expect(sessionManager.prompt(SID, 'later', [], { approvalPolicy: 'full' }, undefined, 'steer')).resolves.toBe(true);
    const [queued] = sessionManager.getQueueState(SID).queue;
    expect(queued.status).toBe('queued');
    expect(session.agent.steer).not.toHaveBeenCalled();
    await sessionManager.sendQueuedNow(SID, queued.id);
    expect(sessionManager.getQueueState(SID).queue).toHaveLength(1);
    expect(session.approvalPolicy).toBe('ask');

    session.phase = 'idle';
    session.agent.state.isStreaming = false;
    await sessionManager.sendQueuedNow(SID, queued.id);
    expect(session.agent.prompt).toHaveBeenCalledOnce();
    expect(session.approvalPolicy).toBe('full');
  });

  it('applies a live policy switch to the running turn and releases a pending card on full access', () => {
    const session = fakeSession('running', true);
    const resolve = vi.fn();
    session.permissionBridge.getPending.mockReturnValue({ toolCallId: 'c1', request: {} });
    (session.permissionBridge as unknown as { resolve: typeof resolve }).resolve = resolve;
    install(session);

    sessionManager.applyApprovalPolicy(SID, 'assist');
    expect(session.approvalPolicy).toBe('assist');
    expect(resolve).not.toHaveBeenCalled();

    sessionManager.applyApprovalPolicy(SID, 'full');
    expect(session.approvalPolicy).toBe('full');
    expect(resolve).toHaveBeenCalledWith('once');
  });

  it('keeps a pending approval active when another message arrives', async () => {
    const session = fakeSession('running', true);
    session.permissionBridge.getPending.mockReturnValue({});
    install(session);
    await expect(sessionManager.prompt(SID, 'follow-up', [], { approvalPolicy: 'ask' }, undefined, 'steer')).resolves.toBe(true);
    const [queued] = sessionManager.getQueueState(SID).queue;
    await sessionManager.sendQueuedNow(SID, queued.id);
    expect(sessionManager.getQueueState(SID).queue).toHaveLength(1);
    expect(session.permissionBridge.cancel).not.toHaveBeenCalled();
    expect(session.agent.steer).not.toHaveBeenCalled();
  });
});

describe('queue on stop', () => {
  async function queueTwo() {
    const session = fakeSession('running', true);
    install(session);
    vi.spyOn(internals, 'flushTree').mockResolvedValue(undefined);
    vi.spyOn(internals, 'getBranchInfo').mockResolvedValue(undefined);
    vi.spyOn(internals, 'annotate').mockImplementation((_, messages) => messages);
    vi.spyOn(internals, 'updateKeepAlive').mockImplementation(() => {});
    const dispatch = vi.spyOn(internals, 'dispatchQueued').mockResolvedValue(undefined);
    await sessionManager.prompt(SID, 'first', [], undefined, undefined, 'queue');
    await sessionManager.prompt(SID, 'second', [], undefined, undefined, 'queue');
    return { session, dispatch };
  }

  it('advances once from the confirmed order even when another viewer submits a stale move', async () => {
    const { dispatch } = await queueTwo();
    await sessionManager.prompt(SID, 'third', [], undefined, undefined, 'queue');
    const expected = sessionManager.getQueueState(SID).queue;
    const [first, second, third] = expected;
    sessionManager.moveQueued(SID, { id: first.id, targetId: third.id, expected });
    sessionManager.moveQueued(SID, { id: second.id, targetId: first.id, expected });
    expect(sessionManager.getQueueState(SID).queue).toEqual([second, third, first]);
    await sessionManager.cancel(SID, { advanceQueue: true });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(SID, expect.objectContaining({ id: second.id }));
    expect(sessionManager.getQueueState(SID).queue).toEqual([third, first]);
  });

  it('waits for teardown, then dispatches the original queue head exactly once', async () => {
    const { session, dispatch } = await queueTwo();
    const idle = Promise.withResolvers<void>();
    session.agent.waitForIdle.mockReturnValue(idle.promise);
    const stopping = sessionManager.cancel(SID, { advanceQueue: true });
    try {
      await sessionManager.cancel(SID, { advanceQueue: true });
      expect(dispatch).not.toHaveBeenCalled();
      expect(sessionManager.getQueueState(SID).paused).toBe(false);
    } finally {
      idle.resolve();
      await stopping;
    }
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(SID, expect.objectContaining({ text: 'first' }));
    expect(sessionManager.getQueueState(SID).queue.map(item => item.text)).toEqual(['second']);
  });

  it('keeps queued items paused when the background stops a detached chat', async () => {
    const { dispatch } = await queueTwo();
    await sessionManager.cancel(SID);
    expect(dispatch).not.toHaveBeenCalled();
    expect(sessionManager.getQueueState(SID)).toMatchObject({
      paused: true, queue: [{ text: 'first' }, { text: 'second' }],
    });
  });

  it('ignores a stale stop while a completed run finishes settling', async () => {
    const { session, dispatch } = await queueTwo();
    session.phase = 'idle';
    await sessionManager.cancel(SID, { advanceQueue: true });
    expect(session.agent.abort).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(sessionManager.getQueueState(SID).queue).toHaveLength(2);
  });

  it('discards a stopped prompt still being prepared, then dispatches the next queued item', async () => {
    const session = fakeSession('idle');
    install(session);
    vi.spyOn(internals, 'annotate').mockImplementation((_, messages) => messages);
    const dispatch = vi.spyOn(internals, 'dispatchQueued').mockResolvedValue(undefined);
    const preparing = Promise.withResolvers<string>();
    vi.mocked(composeUserMessage).mockReturnValueOnce(preparing.promise);
    const starting = sessionManager.prompt(SID, 'still preparing');
    try {
      await vi.waitFor(() => expect(composeUserMessage).toHaveBeenCalledWith('still preparing', expect.anything(),
        expect.anything(), undefined, undefined, [], undefined, true));
      await sessionManager.prompt(SID, 'queued while preparing', [], undefined, undefined, 'queue');
      await sessionManager.cancel(SID, { advanceQueue: true });
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      preparing.resolve('still preparing');
      await starting;
    }
    await expect(starting).resolves.toBe(false);
    expect(session.agent.prompt).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(SID, expect.objectContaining({ text: 'queued while preparing' }));
  });

  it('pauses a dequeued message if the background stops its cold start', async () => {
    const { session, dispatch } = await queueTwo();
    dispatch.mockRestore();
    internals.sessions.delete(SID);
    const coldLoad = Promise.withResolvers<Awaited<ReturnType<typeof sessionStore.load>>>();
    const load = vi.spyOn(sessionStore, 'load').mockReturnValueOnce(coldLoad.promise);
    const [first] = sessionManager.getQueueState(SID).queue;
    const sending = sessionManager.sendQueuedNow(SID, first.id);
    await vi.waitFor(() => expect(load).toHaveBeenCalledWith(SID));
    await sessionManager.cancel(SID);
    coldLoad.resolve(undefined);
    await sending;
    expect(session.agent.prompt).not.toHaveBeenCalled();
    expect(sessionManager.getQueueState(SID)).toMatchObject({
      paused: true, queue: [{ text: 'first' }, { text: 'second' }],
    });
  });
});

describe('activeSessionIds', () => {
  it('包含运行中、尾段 isStreaming 及 pendingStarts 会话，排除空闲与划词浮窗会话', () => {
    const runningId = '00000000-0000-4000-8000-0000000000b1';
    const tailStreamingId = '00000000-0000-4000-8000-0000000000b2';
    const idleId = '00000000-0000-4000-8000-0000000000b3';
    const selectionId = '00000000-0000-4000-8000-0000000000b4';
    const pendingId = '00000000-0000-4000-8000-0000000000b5';

    internals.sessions.set(runningId, fakeSession('running', true));
    internals.sessions.set(tailStreamingId, fakeSession('idle', true));
    internals.sessions.set(idleId, fakeSession('idle', false));
    internals.sessions.set(selectionId, fakeSession('running', true));
    internals.selectionTurns.set(selectionId, {});
    internals.pendingStarts.set(pendingId, {});

    try {
      const ids = new Set(sessionManager.activeSessionIds());
      expect(ids.has(runningId)).toBe(true);
      expect(ids.has(tailStreamingId)).toBe(true);
      expect(ids.has(pendingId)).toBe(true);
      expect(ids.has(idleId)).toBe(false);
      expect(ids.has(selectionId)).toBe(false);
    } finally {
      internals.sessions.delete(runningId);
      internals.sessions.delete(tailStreamingId);
      internals.sessions.delete(idleId);
      internals.sessions.delete(selectionId);
      internals.selectionTurns.delete(selectionId);
      internals.pendingStarts.delete(pendingId);
    }
  });
});

describe('clearSession & compact controls', () => {
  it('rejects clearSession when the session is busy running', async () => {
    install(fakeSession('running', true));
    await expect(sessionManager.clearSession(SID)).rejects.toThrow();
  });

  it('clears all entries in an idle session while keeping session metadata intact', async () => {
    const clearId = 'clear-session-test';
    await sessionStore.createWithMessages(
      { id: clearId, title: 'To Clear', provider: 'p', model: 'm', userInstructions: '', thinkingLevel: 'off' },
      [
        { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: 1 } as AgentMessage,
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'world' }],
          timestamp: 2,
          stopReason: 'stop',
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
        } as unknown as AgentMessage,
      ],
    );
    try {
      expect(await sessionManager.clearSession(clearId)).toBe(true);
      const after = await sessionStore.load(clearId);
      expect(after).toBeDefined();
      expect(after?.messages).toEqual([]);
      expect(after?.provider).toBe('p');
      expect(after?.model).toBe('m');
    } finally {
      await sessionStore.delete(clearId);
    }
  });

  it('rejects explicit compact with a friendly error when session does not exist yet', async () => {
    await expect(
      sessionManager.compact('non-existent-session', { explicit: true }),
    ).rejects.toThrow();
  });

  it('executes lightweight /prune end-to-end: folds old tool output, writes VFS archive, and clearSession cleans archive', async () => {
    const pruneId = '00000000-0000-4000-8000-0000000000bb';
    const longPage = 'HEADER_X_' + '网页正文段落'.repeat(800) + '_FOOTER_Y';
    const msgs: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: '第 1 轮读网页' }], timestamp: 1 } as AgentMessage,
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'tc-1', name: 'read_page', arguments: { url: 'https://example.com' } }],
        timestamp: 2,
        stopReason: 'toolUse',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      } as unknown as AgentMessage,
      {
        role: 'toolResult',
        toolCallId: 'tc-1',
        toolName: 'read_page',
        content: [{ type: 'text', text: longPage }],
        isError: false,
        timestamp: 3,
      } as unknown as AgentMessage,
      {
        role: 'assistant',
        content: [{ type: 'text', text: '读完了' }],
        timestamp: 4,
        stopReason: 'stop',
        usage: { input: 6000, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 6020 },
      } as unknown as AgentMessage,
      { role: 'user', content: [{ type: 'text', text: '第 2 轮追问' }], timestamp: 5 } as AgentMessage,
      {
        role: 'assistant',
        content: [{ type: 'text', text: '回答 2' }],
        timestamp: 6,
        stopReason: 'stop',
        usage: { input: 6100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 6120 },
      } as unknown as AgentMessage,
      { role: 'user', content: [{ type: 'text', text: '第 3 轮' }], timestamp: 7 } as AgentMessage,
      {
        role: 'assistant',
        content: [{ type: 'text', text: '回答 3' }],
        timestamp: 8,
        stopReason: 'stop',
        usage: { input: 6200, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 6220 },
      } as unknown as AgentMessage,
    ];
    await sessionStore.createWithMessages(
      { id: pruneId, title: 'Prune Test', provider: 'p', model: 'm', userInstructions: '', thinkingLevel: 'off' },
      msgs,
    );
    const opened = await sessionStore.open(pruneId);
    const session = Object.assign(fakeSession('idle'), {
      sessionId: pruneId,
      sessionCreated: true,
      tree: opened!.tree,
      treeChain: Promise.resolve(),
      committedCount: opened!.record.messages.length,
      entryIds: [...opened!.entryIds],
      toolCtx: { getPendingRequests: () => [], dispose: vi.fn() },
      permissionBridge: { getPending: () => undefined, cancel: vi.fn() },
    });
    (session.agent.state as { messages: AgentMessage[] }).messages = [...opened!.record.messages];
    internals.sessions.set(pruneId, session);
    try {
      await sessionManager.compact(pruneId, { strategy: 'light', explicit: true });
      const last = session.agent.state.messages.at(-1) as unknown as {
        role: string;
        strategy?: string;
        tokensBefore?: number;
        tokensAfter?: number;
        archivePaths?: string[];
      };
      expect(last.role).toBe('compactionSummary');
      expect(last.strategy).toBe('light');
      expect(last.tokensAfter).toBeLessThan(last.tokensBefore!);
      expect(last.archivePaths?.length).toBe(1);
      expect(await vfs.exists(last.archivePaths![0])).toBe(true);

      // `/clear` 应同步清理消息与 `.context-archive/` 目录
      await sessionManager.clearSession(pruneId);
      expect(session.agent.state.messages).toEqual([]);
      expect(await vfs.exists(last.archivePaths![0])).toBe(false);
    } finally {
      sessionManager.destroySession(pruneId);
      await sessionStore.delete(pruneId);
    }
  });

  it('clearSession removes .shell-outputs/ and resets live runShell /tmp while preserving user workspace files', async () => {
    const clearShellId = '00000000-0000-4000-8000-0000000000cd';
    const spillFile = `/workspaces/${clearShellId}/.shell-outputs/call-1.log`;
    const userFile = `/workspaces/${clearShellId}/report.md`;
    await vfs.writeFile(spillFile, 'spilled output');
    await vfs.writeFile(userFile, '# Report');
    await sessionStore.createWithMessages(
      { id: clearShellId, title: 'Clear Shell Test', provider: 'p', model: 'm', userInstructions: '', thinkingLevel: 'off' },
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 } as AgentMessage],
    );
    const opened = await sessionStore.open(clearShellId);
    const { ctx } = await createSessionTools(clearShellId, false);
    const session = Object.assign(fakeSession('idle'), {
      sessionId: clearShellId,
      sessionCreated: true,
      tree: opened!.tree,
      treeChain: Promise.resolve(),
      committedCount: opened!.record.messages.length,
      entryIds: [...opened!.entryIds],
      toolCtx: ctx,
      permissionBridge: { getPending: () => undefined, cancel: vi.fn() },
    });
    (session.agent.state as { messages: AgentMessage[] }).messages = [...opened!.record.messages];
    internals.sessions.set(clearShellId, session);
    try {
      // 先在真实 runShell 的内存 /tmp、cwd 与 export 变量中写入会话上下文
      await vfs.mkdir(`/workspaces/${clearShellId}/sub`);
      const seedStateArgs = { command: 'cd sub && export REGION=east && echo temp-data > /tmp/scratch.txt' };
      await ctx.runShell.gate.classify(seedStateArgs, 'seed-tmp', []);
      ctx.runShell.gate.approveExecution('seed-tmp');
      await ctx.runShell.tool.execute('seed-tmp', seedStateArgs);

      expect(sessionManager.getLiveShellRunner(clearShellId)?.getState()).toEqual({
        workspaceRoot: `/workspaces/${clearShellId}`,
        cwd: `/workspaces/${clearShellId}/sub`,
        relativeCwd: 'sub',
        envKeys: ['REGION'],
      });
      expect(sessionManager.getLiveShellRunner('../bad')).toBeNull();

      // 运行中会话拒绝 resetLiveShell；空闲后可单独重置上下文而不删持久文件
      session.phase = 'running';
      expect(sessionManager.resetLiveShell(clearShellId)).toBe('busy');
      session.phase = 'idle';
      expect(sessionManager.resetLiveShell(clearShellId)).toBe('reset');
      expect(sessionManager.resetLiveShell('../bad')).toBe('none');
      expect(sessionManager.getLiveShellRunner(clearShellId)?.getState()).toEqual({
        workspaceRoot: `/workspaces/${clearShellId}`,
        cwd: `/workspaces/${clearShellId}`,
        relativeCwd: '',
        envKeys: [],
      });

      // 重新写入状态后再测 clearSession 一并清空 .shell-outputs/ 与 Shell 上下文
      await ctx.runShell.gate.classify(seedStateArgs, 'seed-tmp-2', []);
      ctx.runShell.gate.approveExecution('seed-tmp-2');
      await ctx.runShell.tool.execute('seed-tmp-2', seedStateArgs);

      await sessionManager.clearSession(clearShellId);

      // 断言 .shell-outputs/ 已删除、持久工作区文件保留、内存 /tmp 与 cwd/env 已清空
      expect(await vfs.exists(spillFile)).toBe(false);
      expect(await vfs.exists(`/workspaces/${clearShellId}/.shell-outputs`)).toBe(false);
      expect(await vfs.readFile(userFile, 'utf8')).toBe('# Report');
      expect(sessionManager.getLiveShellRunner(clearShellId)?.getState()).toEqual({
        workspaceRoot: `/workspaces/${clearShellId}`,
        cwd: `/workspaces/${clearShellId}`,
        relativeCwd: '',
        envKeys: [],
      });

      const checkTmpArgs = { command: 'test ! -e /tmp/scratch.txt && test -z "${REGION:-}" && cat report.md' };
      await ctx.runShell.gate.classify(checkTmpArgs, 'check-tmp', []);
      ctx.runShell.gate.approveExecution('check-tmp');
      const checkRes = await ctx.runShell.tool.execute('check-tmp', checkTmpArgs);
      expect(checkRes.details.exitCode).toBe(0);
      expect(checkRes.details.stdout).toBe('# Report');
    } finally {
      sessionManager.destroySession(clearShellId);
      await sessionStore.delete(clearShellId);
      await vfs.rm(`/workspaces/${clearShellId}`, { recursive: true, force: true });
    }
  });

  it('undoShellCheckpoint delegates to live runShell, refuses busy sessions, and clears checkpoints on clearSession/destroySession', async () => {
    const undoSessionId = '00000000-0000-4000-8000-0000000000cf';
    const targetFile = `/workspaces/${undoSessionId}/draft.txt`;
    await vfs.writeFile(targetFile, 'original-v0\n');
    await sessionStore.createWithMessages(
      { id: undoSessionId, title: 'Undo Shell Test', provider: 'p', model: 'm', userInstructions: '', thinkingLevel: 'off' },
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 } as AgentMessage],
    );
    const opened = await sessionStore.open(undoSessionId);
    const { ctx } = await createSessionTools(undoSessionId, false);
    const session = Object.assign(fakeSession('idle'), {
      sessionId: undoSessionId,
      sessionCreated: true,
      tree: opened!.tree,
      treeChain: Promise.resolve(),
      committedCount: opened!.record.messages.length,
      entryIds: [...opened!.entryIds],
      toolCtx: ctx,
      permissionBridge: { getPending: () => undefined, cancel: vi.fn() },
    });
    (session.agent.state as { messages: AgentMessage[] }).messages = [...opened!.record.messages];
    internals.sessions.set(undoSessionId, session);

    try {
      // 1. 非活跃会话或非法 ID 返回 not_found
      expect(await sessionManager.undoShellCheckpoint('00000000-0000-4000-8000-00000000dead', 'cp-1'))
        .toEqual({ ok: false, reason: 'not_found' });
      expect(await sessionManager.undoShellCheckpoint('not-a-uuid', 'cp-1'))
        .toEqual({ ok: false, reason: 'not_found' });

      // 2. 通过真实 runShell 修改工作区文件并拿到检查点
      const editArgs = { command: 'echo edited-v1 > draft.txt' };
      await ctx.runShell.gate.classify(editArgs, 'undo-1', []);
      ctx.runShell.gate.approveExecution('undo-1');
      const editRes = await ctx.runShell.tool.execute('undo-1', editArgs);
      const cp1 = editRes.details.undoCheckpointId!;
      expect(cp1).toBeTruthy();
      expect(await vfs.readFile(targetFile, 'utf8')).toBe('edited-v1\n');

      // 3. 会话运行中（busy）拒绝撤销且不改写工作区
      session.phase = 'running';
      expect(await sessionManager.undoShellCheckpoint(undoSessionId, cp1)).toEqual({
        ok: false,
        reason: 'busy',
      });
      expect(await vfs.readFile(targetFile, 'utf8')).toBe('edited-v1\n');

      // 4. 空闲后撤销成功并还原文件
      session.phase = 'idle';
      const undone = await sessionManager.undoShellCheckpoint(undoSessionId, cp1);
      expect(undone).toEqual({
        ok: true,
        restored: [{ path: targetFile, kind: 'modified' }],
      });
      expect(await vfs.readFile(targetFile, 'utf8')).toBe('original-v0\n');
      expect(await sessionManager.undoShellCheckpoint(undoSessionId, cp1)).toEqual({
        ok: false,
        reason: 'already_undone',
      });

      // 5. clearSession 清空检查点
      const edit2Args = { command: 'echo edited-v2 > draft.txt' };
      await ctx.runShell.gate.classify(edit2Args, 'undo-2', []);
      ctx.runShell.gate.approveExecution('undo-2');
      const edit2Res = await ctx.runShell.tool.execute('undo-2', edit2Args);
      const cp2 = edit2Res.details.undoCheckpointId!;

      // 通过真实 IPC handler `chatClientHandlers.shell_undo` 验证端口校验、冲突检测与 force 覆盖
      const extUrl = fakeBrowser.runtime.getURL('sidepanel.html');
      const posted: unknown[] = [];
      const extPort = {
        sender: { id: fakeBrowser.runtime.id, url: extUrl },
        postMessage: vi.fn((m: unknown) => { posted.push(m); }),
      } as unknown as chrome.runtime.Port;
      const untrustedPort = {
        sender: { id: fakeBrowser.runtime.id, url: 'https://evil.example/' },
        postMessage: vi.fn(),
      } as unknown as chrome.runtime.Port;

      // 非扩展页面来源被直接忽略
      await chatClientHandlers.shell_undo!(untrustedPort, {
        type: 'shell_undo',
        sessionId: undoSessionId,
        checkpointId: cp2,
      });
      expect(untrustedPort.postMessage).not.toHaveBeenCalled();

      // 未订阅该会话的扩展端口返回 not_found（不会挂起前端 Promise）
      await chatClientHandlers.shell_undo!(extPort, {
        type: 'shell_undo',
        sessionId: undoSessionId,
        checkpointId: cp2,
      });
      expect(posted.at(-1)).toEqual({
        type: 'shell_undo_result',
        sessionId: undoSessionId,
        checkpointId: cp2,
        result: { ok: false, reason: 'not_found' },
      });

      addViewing(extPort, undoSessionId);
      try {
        // 后续改写文件后经 IPC 撤销应返回 conflict，带 force: true 则成功覆盖还原
        await vfs.writeFile(targetFile, 'external-edit\n');
        await chatClientHandlers.shell_undo!(extPort, {
          type: 'shell_undo',
          sessionId: undoSessionId,
          checkpointId: cp2,
        });
        expect(posted.at(-1)).toEqual({
          type: 'shell_undo_result',
          sessionId: undoSessionId,
          checkpointId: cp2,
          result: { ok: false, reason: 'conflict', conflicts: [targetFile] },
        });
        expect(await vfs.readFile(targetFile, 'utf8')).toBe('external-edit\n');

        await chatClientHandlers.shell_undo!(extPort, {
          type: 'shell_undo',
          sessionId: undoSessionId,
          checkpointId: cp2,
          requestId: 'req-force-1',
          force: true,
        });
        expect(posted.at(-1)).toEqual({
          type: 'shell_undo_result',
          sessionId: undoSessionId,
          checkpointId: cp2,
          requestId: 'req-force-1',
          result: { ok: true, restored: [{ path: targetFile, kind: 'modified' }] },
        });
        expect(await vfs.readFile(targetFile, 'utf8')).toBe('original-v0\n');
      } finally {
        clearViewing(extPort);
      }

      const editClearArgs = { command: 'echo edited-before-clear > draft.txt' };
      await ctx.runShell.gate.classify(editClearArgs, 'undo-clear', []);
      ctx.runShell.gate.approveExecution('undo-clear');
      const editClearRes = await ctx.runShell.tool.execute('undo-clear', editClearArgs);
      const cpClear = editClearRes.details.undoCheckpointId!;
      await sessionManager.clearSession(undoSessionId);
      expect(await sessionManager.undoShellCheckpoint(undoSessionId, cpClear)).toEqual({
        ok: false,
        reason: 'not_found',
      });

      // 6. destroySession 清空检查点
      const edit3Args = { command: 'echo edited-v3 > draft.txt' };
      await ctx.runShell.gate.classify(edit3Args, 'undo-3', []);
      ctx.runShell.gate.approveExecution('undo-3');
      const edit3Res = await ctx.runShell.tool.execute('undo-3', edit3Args);
      const cp3 = edit3Res.details.undoCheckpointId!;
      sessionManager.destroySession(undoSessionId);
      expect(await sessionManager.undoShellCheckpoint(undoSessionId, cp3)).toEqual({
        ok: false,
        reason: 'not_found',
      });
    } finally {
      sessionManager.destroySession(undoSessionId);
      await sessionStore.delete(undoSessionId);
      await vfs.rm(`/workspaces/${undoSessionId}`, { recursive: true, force: true });
    }
  });

  it('queues normal prompts arriving mid-shell-undo and blocks undo during active transcript edits', async () => {
    const raceSessionId = '00000000-0000-4000-8000-0000000000d2';
    const targetFile = `/workspaces/${raceSessionId}/work.txt`;
    await vfs.writeFile(targetFile, 'base\n');
    await sessionStore.createWithMessages(
      { id: raceSessionId, title: 'Undo Concurrency Test', provider: 'p', model: 'm', userInstructions: '', thinkingLevel: 'off' },
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 } as AgentMessage],
    );
    const opened = await sessionStore.open(raceSessionId);
    const { ctx } = await createSessionTools(raceSessionId, false);
    const session = Object.assign(fakeSession('idle'), {
      sessionId: raceSessionId,
      sessionCreated: true,
      tree: opened!.tree,
      treeChain: Promise.resolve(),
      committedCount: opened!.record.messages.length,
      entryIds: [...opened!.entryIds],
      toolCtx: ctx,
      permissionBridge: { getPending: () => undefined, cancel: vi.fn() },
    });
    (session.agent.state as { messages: AgentMessage[] }).messages = [...opened!.record.messages];
    internals.sessions.set(raceSessionId, session);

    const startPromptSpy = vi.spyOn(
      sessionManager as unknown as { startPrompt: (...args: unknown[]) => Promise<boolean> },
      'startPrompt',
    ).mockResolvedValue(true);

    try {
      const editArgs = { command: 'echo changed > work.txt' };
      await ctx.runShell.gate.classify(editArgs, 'race-1', []);
      ctx.runShell.gate.approveExecution('race-1');
      const editRes = await ctx.runShell.tool.execute('race-1', editArgs);
      const cpId = editRes.details.undoCheckpointId!;

      // 1. 挂起 undoCheckpoint，并在撤销进行中发起普通 prompt（不带 delivery）
      const gate = Promise.withResolvers<void>();
      const origUndo = ctx.runShell.undoCheckpoint.bind(ctx.runShell);
      vi.spyOn(ctx.runShell, 'undoCheckpoint').mockImplementationOnce(async (id, opts) => {
        await gate.promise;
        return origUndo(id, opts);
      });

      const undoPromise = sessionManager.undoShellCheckpoint(raceSessionId, cpId);
      expect(sessionManager.isBusy(raceSessionId)).toBe(true);

      // 普通发送（delivery === undefined）不得绕过 shellUndoInFlight 并发进入 startPrompt
      const accepted = await sessionManager.prompt(raceSessionId, 'follow up during undo');
      expect(accepted).toBe(true);
      expect(startPromptSpy).not.toHaveBeenCalled();
      expect(sessionManager.getQueueState(raceSessionId).queue).toHaveLength(1);

      // 撤销结束后必须自动排空队列中的消息
      gate.resolve();
      expect((await undoPromise).ok).toBe(true);
      await vi.waitFor(() => {
        expect(startPromptSpy).toHaveBeenCalledTimes(1);
      });
      expect(sessionManager.getQueueState(raceSessionId).queue).toHaveLength(0);

      // 2. 转录编辑（如 clearSession）进行中时，undoShellCheckpoint 必须返回 busy 而非竞态执行
      const transcriptEdits = (sessionManager as unknown as { transcriptEdits: Map<string, Promise<unknown>> }).transcriptEdits;
      transcriptEdits.set(raceSessionId, Promise.resolve());
      try {
        expect(await sessionManager.undoShellCheckpoint(raceSessionId, 'any-cp')).toEqual({
          ok: false,
          reason: 'busy',
        });
      } finally {
        transcriptEdits.delete(raceSessionId);
      }
    } finally {
      startPromptSpy.mockRestore();
      sessionManager.destroySession(raceSessionId);
      await sessionStore.delete(raceSessionId);
      await vfs.rm(`/workspaces/${raceSessionId}`, { recursive: true, force: true });
    }
  });

  it('destroys session before removing workspace on session_delete so an in-flight shell_undo cannot resurrect it', async () => {
    const delRaceId = '00000000-0000-4000-8000-0000000000d3';
    const workspaceRoot = `/workspaces/${delRaceId}`;
    const fileA = `${workspaceRoot}/a.txt`;
    const fileB = `${workspaceRoot}/b.txt`;
    await vfs.writeFile(fileA, 'orig-a\n');
    await vfs.writeFile(fileB, 'orig-b\n');
    await sessionStore.createWithMessages(
      { id: delRaceId, title: 'Delete Race Test', provider: 'p', model: 'm', userInstructions: '', thinkingLevel: 'off' },
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 } as AgentMessage],
    );
    const opened = await sessionStore.open(delRaceId);
    const { ctx } = await createSessionTools(delRaceId, false);
    const session = Object.assign(fakeSession('idle'), {
      sessionId: delRaceId,
      sessionCreated: true,
      tree: opened!.tree,
      treeChain: Promise.resolve(),
      committedCount: opened!.record.messages.length,
      entryIds: [...opened!.entryIds],
      toolCtx: ctx,
      permissionBridge: { getPending: () => undefined, cancel: vi.fn() },
    });
    (session.agent.state as { messages: AgentMessage[] }).messages = [...opened!.record.messages];
    internals.sessions.set(delRaceId, session);

    const extPort = {
      sender: { id: fakeBrowser.runtime.id, url: fakeBrowser.runtime.getURL('sidepanel.html') },
      postMessage: vi.fn(),
    } as unknown as chrome.runtime.Port;

    try {
      const editArgs = { command: 'echo mod-a > a.txt && echo mod-b > b.txt' };
      await ctx.runShell.gate.classify(editArgs, 'del-race-1', []);
      ctx.runShell.gate.approveExecution('del-race-1');
      const editRes = await ctx.runShell.tool.execute('del-race-1', editArgs);
      const cpId = editRes.details.undoCheckpointId!;
      expect(cpId).toBeTruthy();

      // 在 Stage 3 还原第一个文件（a.txt）完成后、尚未写 b.txt 前，并发触发真实 chatClientHandlers.session_delete，
      // 并将 sessionStore.delete 门控到 undoCheckpointInternal 恢复执行之后：
      // 若 destroySession 放在 vfs.rm 之后，undo 会在 vfs.rm 结束后继续写 b.txt 复活工作区；
      // 正确顺序（destroySession 先于 vfs.rm）则令 undo 立即以 not_found 退出且工作区彻底消失。
      const origWriteFile = vfs.writeFile.bind(vfs);
      const origRm = vfs.rm.bind(vfs);
      const origStoreDelete = sessionStore.delete.bind(sessionStore);
      const rmFinished = Promise.withResolvers<void>();
      const allowDbDelete = Promise.withResolvers<void>();
      let deletePromise: Promise<void> | undefined;

      const rmSpy = vi.spyOn(vfs, 'rm').mockImplementation(async (p, opts) => {
        const res = await origRm(p, opts);
        if (p === workspaceRoot) {
          rmFinished.resolve();
        }
        return res;
      });
      const storeDeleteSpy = vi.spyOn(sessionStore, 'delete').mockImplementation(async (id) => {
        if (id === delRaceId) {
          await allowDbDelete.promise;
        }
        return origStoreDelete(id);
      });
      const writeSpy = vi.spyOn(vfs, 'writeFile').mockImplementation(async (p, data, opts, check) => {
        const out = await origWriteFile(p, data, opts, check);
        if (!deletePromise && p === fileA) {
          deletePromise = Promise.resolve(
            chatClientHandlers.session_delete!(extPort, {
              type: 'session_delete',
              sessionIds: [delRaceId],
            }),
          );
          await rmFinished.promise;
        }
        return out;
      });
      try {
        const undoResult = await sessionManager.undoShellCheckpoint(delRaceId, cpId);
        expect(deletePromise).toBeDefined();
        allowDbDelete.resolve();
        await deletePromise;
        expect(undoResult).toEqual({ ok: false, reason: 'not_found' });
      } finally {
        allowDbDelete.resolve();
        writeSpy.mockRestore();
        rmSpy.mockRestore();
        storeDeleteSpy.mockRestore();
      }

      expect(await vfs.exists(workspaceRoot)).toBe(false);
      await expect(vfs.lstat(workspaceRoot)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await sessionStore.load(delRaceId)).toBeUndefined();
      expect(sessionManager.isBusy(delRaceId)).toBe(false);
      expect(sessionManager.hasActiveSession()).toBe(false);

      // 2. 冲突预检的非串行只读阶段（vfs.readFile 即将读取文件）并发触发真实 session_delete：
      //    真实 vfs.rm 在脚下删掉工作区，底层 LightningFS 抛出真实 ENOENT，
      //    undoCheckpointInternal 的 catch(isStale()) 必须将其收敛为 not_found 而非向外抛错。
      const delReadId = '00000000-0000-4000-8000-0000000000d6';
      const readRoot = `/workspaces/${delReadId}`;
      const readTarget = `${readRoot}/target.txt`;
      await vfs.writeFile(readTarget, 'before\n');
      await sessionStore.createWithMessages(
        { id: delReadId, title: 'Delete Read Race', provider: 'p', model: 'm', userInstructions: '', thinkingLevel: 'off' },
        [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 } as AgentMessage],
      );
      const openedRead = await sessionStore.open(delReadId);
      const { ctx: readCtx } = await createSessionTools(delReadId, false);
      const readSession = Object.assign(fakeSession('idle'), {
        sessionId: delReadId,
        sessionCreated: true,
        tree: openedRead!.tree,
        treeChain: Promise.resolve(),
        committedCount: openedRead!.record.messages.length,
        entryIds: [...openedRead!.entryIds],
        toolCtx: readCtx,
        permissionBridge: { getPending: () => undefined, cancel: vi.fn() },
      });
      (readSession.agent.state as { messages: AgentMessage[] }).messages = [...openedRead!.record.messages];
      internals.sessions.set(delReadId, readSession);

      try {
        const readEditArgs = { command: 'echo after > target.txt' };
        await readCtx.runShell.gate.classify(readEditArgs, 'del-read-1', []);
        readCtx.runShell.gate.approveExecution('del-read-1');
        const readEditRes = await readCtx.runShell.tool.execute('del-read-1', readEditArgs);
        const readCpId = readEditRes.details.undoCheckpointId!;

        const origReadFile = vfs.readFile.bind(vfs);
        let readDeletePromise: Promise<void> | undefined;
        let sawRealEnoent = false;
        const readSpy = vi.spyOn(vfs, 'readFile').mockImplementation(async (p, opts) => {
          if (!readDeletePromise && p === readTarget) {
            readDeletePromise = Promise.resolve(
              chatClientHandlers.session_delete!(extPort, {
                type: 'session_delete',
                sessionIds: [delReadId],
              }),
            );
            await readDeletePromise;
            try {
              return await origReadFile(p, opts as undefined);
            } catch (err) {
              if ((err as { code?: string })?.code === 'ENOENT') {
                sawRealEnoent = true;
              }
              throw err;
            }
          }
          return origReadFile(p, opts as undefined);
        });
        try {
          const readUndoResult = await sessionManager.undoShellCheckpoint(delReadId, readCpId);
          expect(sawRealEnoent).toBe(true);
          expect(readUndoResult).toEqual({ ok: false, reason: 'not_found' });
        } finally {
          readSpy.mockRestore();
        }
        expect(await vfs.exists(readRoot)).toBe(false);
        expect(await sessionStore.load(delReadId)).toBeUndefined();
      } finally {
        sessionManager.destroySession(delReadId);
        await sessionStore.delete(delReadId);
        await vfs.rm(readRoot, { recursive: true, force: true });
      }
    } finally {
      sessionManager.destroySession(delRaceId);
      await sessionStore.delete(delRaceId);
      await vfs.rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('blocks compact() and reports hasActiveSession() while shellUndoInFlight is active', async () => {
    const compactRaceId = '00000000-0000-4000-8000-0000000000d4';
    const translate = vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation((key) => key);
    const targetFile = `/workspaces/${compactRaceId}/doc.txt`;
    await vfs.writeFile(targetFile, 'v0\n');
    await sessionStore.createWithMessages(
      { id: compactRaceId, title: 'Undo Compact Gate', provider: 'p', model: 'm', userInstructions: '', thinkingLevel: 'off' },
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 } as AgentMessage],
    );
    const opened = await sessionStore.open(compactRaceId);
    const { ctx } = await createSessionTools(compactRaceId, false);
    const session = Object.assign(fakeSession('idle'), {
      sessionId: compactRaceId,
      sessionCreated: true,
      tree: opened!.tree,
      treeChain: Promise.resolve(),
      committedCount: opened!.record.messages.length,
      entryIds: [...opened!.entryIds],
      toolCtx: ctx,
      permissionBridge: { getPending: () => undefined, cancel: vi.fn() },
    });
    (session.agent.state as { messages: AgentMessage[] }).messages = [...opened!.record.messages];
    internals.sessions.set(compactRaceId, session);

    try {
      const editArgs = { command: 'echo v1 > doc.txt' };
      await ctx.runShell.gate.classify(editArgs, 'compact-gate-1', []);
      ctx.runShell.gate.approveExecution('compact-gate-1');
      const editRes = await ctx.runShell.tool.execute('compact-gate-1', editArgs);
      const cpId = editRes.details.undoCheckpointId!;

      const gate = Promise.withResolvers<void>();
      const origUndo = ctx.runShell.undoCheckpoint.bind(ctx.runShell);
      vi.spyOn(ctx.runShell, 'undoCheckpoint').mockImplementationOnce(async (id, opts) => {
        await gate.promise;
        return origUndo(id, opts);
      });

      expect(sessionManager.hasActiveSession()).toBe(false);
      const undoPromise = sessionManager.undoShellCheckpoint(compactRaceId, cpId);
      expect(sessionManager.hasActiveSession()).toBe(true);
      expect(sessionManager.isBusy(compactRaceId)).toBe(true);
      expect(sessionManager.hasActiveTurn(compactRaceId)).toBe(false);

      await expect(
        sessionManager.compact(compactRaceId, { explicit: true }),
      ).rejects.toThrow(t('errors.compactionBusy'));
      // 非显式压缩在 shellUndoInFlight 期间静默跳过
      await expect(sessionManager.compact(compactRaceId)).resolves.toBeUndefined();

      gate.resolve();
      expect((await undoPromise).ok).toBe(true);
      expect(sessionManager.hasActiveSession()).toBe(false);
    } finally {
      translate.mockRestore();
      sessionManager.destroySession(compactRaceId);
      await sessionStore.delete(compactRaceId);
      await vfs.rm(`/workspaces/${compactRaceId}`, { recursive: true, force: true });
    }
  });

  it('unpauses a paused queue on normal prompt during shell_undo and omits runContinues on prepare errors', async () => {
    const uiRaceId = '00000000-0000-4000-8000-0000000000d5';
    const targetFile = `/workspaces/${uiRaceId}/state.txt`;
    await vfs.writeFile(targetFile, 'init\n');
    await sessionStore.createWithMessages(
      { id: uiRaceId, title: 'Undo UI Stranding Guard', provider: 'p', model: 'm', userInstructions: '', thinkingLevel: 'off' },
      [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 } as AgentMessage],
    );
    const opened = await sessionStore.open(uiRaceId);
    const { ctx } = await createSessionTools(uiRaceId, false);
    const session = Object.assign(fakeSession('idle'), {
      sessionId: uiRaceId,
      sessionCreated: true,
      tree: opened!.tree,
      treeChain: Promise.resolve(),
      committedCount: opened!.record.messages.length,
      entryIds: [...opened!.entryIds],
      toolCtx: ctx,
      permissionBridge: { getPending: () => undefined, cancel: vi.fn() },
    });
    (session.agent.state as { messages: AgentMessage[] }).messages = [...opened!.record.messages];
    internals.sessions.set(uiRaceId, session);

    const startPromptSpy = vi.spyOn(
      sessionManager as unknown as { startPrompt: (...args: unknown[]) => Promise<boolean> },
      'startPrompt',
    );
    const posted: Array<Record<string, unknown>> = [];
    const extPort = {
      sender: { id: fakeBrowser.runtime.id, url: fakeBrowser.runtime.getURL('sidepanel.html') },
      postMessage: vi.fn((m: Record<string, unknown>) => { posted.push(m); }),
    } as unknown as chrome.runtime.Port;

    try {
      const editArgs = { command: 'echo next > state.txt' };
      await ctx.runShell.gate.classify(editArgs, 'ui-race-1', []);
      ctx.runShell.gate.approveExecution('ui-race-1');
      const editRes = await ctx.runShell.tool.execute('ui-race-1', editArgs);
      const cpId = editRes.details.undoCheckpointId!;

      // 先通过一次失败的首轮构造「存在待发消息且处于 paused=true 的队列」
      const failGate = Promise.withResolvers<boolean>();
      startPromptSpy.mockReturnValueOnce(failGate.promise);
      const failedRun = sessionManager.prompt(uiRaceId, 'will-fail');
      await vi.waitFor(() => expect(startPromptSpy).toHaveBeenCalledTimes(1));
      await sessionManager.prompt(uiRaceId, 'earlier-queued');
      failGate.reject(new Error('transient upstream failure'));
      await expect(failedRun).rejects.toThrow('transient upstream failure');
      expect(sessionManager.getQueueState(uiRaceId)).toMatchObject({
        paused: true,
        queue: [{ text: 'earlier-queued' }],
      });

      startPromptSpy.mockClear();
      startPromptSpy.mockResolvedValue(true);

      // 挂起 shell_undo
      const undoGate = Promise.withResolvers<void>();
      const origUndo = ctx.runShell.undoCheckpoint.bind(ctx.runShell);
      vi.spyOn(ctx.runShell, 'undoCheckpoint').mockImplementationOnce(async (id, opts) => {
        await undoGate.promise;
        return origUndo(id, opts);
      });
      const undoPromise = sessionManager.undoShellCheckpoint(uiRaceId, cpId);

      // (b) shell_undo 在途且无活跃对话轮时，prompt 准备阶段失败不得附带 runContinues: true
      chatClientHandlers.prompt!(extPort, {
        type: 'prompt',
        sessionId: uiRaceId,
        text: 'bad skill during undo',
        requestId: 'req-prep-fail-undo',
        selectedSkills: [{ name: 'missing-skill', filePath: '/home/user/.cebian/skills/missing-skill/SKILL.md' }],
      });
      await vi.waitFor(() => {
        expect(posted.some((m) => m.type === 'error' && m.sessionId === uiRaceId)).toBe(true);
      });
      const errorMsg = posted.find((m) => m.type === 'error' && m.sessionId === uiRaceId)!;
      expect(errorMsg.runContinues).toBeUndefined();
      // 准备失败不应误解除原本暂停的队列
      expect(sessionManager.getQueueState(uiRaceId).paused).toBe(true);

      // (a) 正常发送普通 prompt（delivery === undefined）进入排队时，必须解除暂停并在撤销结束后自动排空拉起
      const accepted = await sessionManager.prompt(uiRaceId, 'normal-during-undo');
      expect(accepted).toBe(true);
      expect(startPromptSpy).not.toHaveBeenCalled();
      expect(sessionManager.getQueueState(uiRaceId)).toMatchObject({
        paused: false,
        queue: [{ text: 'earlier-queued' }, { text: 'normal-during-undo' }],
      });

      undoGate.resolve();
      expect((await undoPromise).ok).toBe(true);
      await vi.waitFor(() => {
        expect(startPromptSpy).toHaveBeenCalledTimes(1);
      });
      expect(startPromptSpy.mock.calls[0][1]).toBe('earlier-queued');
      expect(sessionManager.getQueueState(uiRaceId).queue.map((item) => item.text)).toEqual(['normal-during-undo']);

      // 对照验证：真有活跃对话轮（phase === 'running'）时，prompt 准备失败仍附带 runContinues: true
      posted.length = 0;
      session.phase = 'running';
      chatClientHandlers.prompt!(extPort, {
        type: 'prompt',
        sessionId: uiRaceId,
        text: 'bad skill during running turn',
        requestId: 'req-prep-fail-running',
        delivery: 'queue',
        selectedSkills: [{ name: 'missing-skill', filePath: '/home/user/.cebian/skills/missing-skill/SKILL.md' }],
      });
      await vi.waitFor(() => {
        expect(posted.some((m) => m.type === 'error' && m.sessionId === uiRaceId)).toBe(true);
      });
      const runningErrorMsg = posted.find((m) => m.type === 'error' && m.sessionId === uiRaceId)!;
      expect(runningErrorMsg.runContinues).toBe(true);
    } finally {
      clearViewing(extPort);
      startPromptSpy.mockRestore();
      sessionManager.destroySession(uiRaceId);
      await sessionStore.delete(uiRaceId);
      await vfs.rm(`/workspaces/${uiRaceId}`, { recursive: true, force: true });
    }
  });

  it('broadcasts authoritative session_state to revert optimistic retry() and editMessage() during shell_undo', async () => {
    const rewindRaceId = '00000000-0000-4000-8000-0000000000d7';
    const targetFile = `/workspaces/${rewindRaceId}/note.txt`;
    await vfs.writeFile(targetFile, 'v0\n');
    const initialMessages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'first question' }], timestamp: 1 } as AgentMessage,
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'first reply' }],
        timestamp: 2,
        stopReason: 'stop',
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
      } as unknown as AgentMessage,
    ];
    await sessionStore.createWithMessages(
      { id: rewindRaceId, title: 'Undo Rewind Reconciliation', provider: 'p', model: 'm', userInstructions: '', thinkingLevel: 'off' },
      initialMessages,
    );
    const opened = await sessionStore.open(rewindRaceId);
    const { ctx } = await createSessionTools(rewindRaceId, false);
    const session = Object.assign(fakeSession('idle'), {
      sessionId: rewindRaceId,
      sessionCreated: true,
      compactingInTurn: false,
      tree: opened!.tree,
      treeChain: Promise.resolve(),
      committedCount: opened!.record.messages.length,
      entryIds: [...opened!.entryIds],
      toolCtx: ctx,
      permissionBridge: { getPending: () => undefined, cancel: vi.fn() },
    });
    (session.agent.state as { messages: AgentMessage[] }).messages = [...opened!.record.messages];
    internals.sessions.set(rewindRaceId, session);

    const posted: Array<Record<string, unknown>> = [];
    const extPort = {
      sender: { id: fakeBrowser.runtime.id, url: fakeBrowser.runtime.getURL('sidepanel.html') },
      postMessage: vi.fn((m: Record<string, unknown>) => { posted.push(m); }),
    } as unknown as chrome.runtime.Port;
    const secondPosted: Array<Record<string, unknown>> = [];
    const secondPort = {
      sender: { id: fakeBrowser.runtime.id, url: fakeBrowser.runtime.getURL('sidepanel.html') },
      postMessage: vi.fn((m: Record<string, unknown>) => { secondPosted.push(m); }),
    } as unknown as chrome.runtime.Port;
    addViewing(extPort, rewindRaceId);
    addViewing(secondPort, rewindRaceId);

    const undoGate = Promise.withResolvers<void>();
    let undoPromise: Promise<unknown> | undefined;
    try {
      const editArgs = { command: 'echo v1 > note.txt' };
      await ctx.runShell.gate.classify(editArgs, 'rewind-undo-1', []);
      ctx.runShell.gate.approveExecution('rewind-undo-1');
      const editRes = await ctx.runShell.tool.execute('rewind-undo-1', editArgs);
      const cpId = editRes.details.undoCheckpointId!;

      const origUndo = ctx.runShell.undoCheckpoint.bind(ctx.runShell);
      vi.spyOn(ctx.runShell, 'undoCheckpoint').mockImplementationOnce(async (id, opts) => {
        await undoGate.promise;
        return origUndo(id, opts);
      });

      undoPromise = sessionManager.undoShellCheckpoint(rewindRaceId, cpId);
      expect(sessionManager.isBusy(rewindRaceId)).toBe(true);
      expect(sessionManager.hasActiveTurn(rewindRaceId)).toBe(false);

      // 1. retry()（含最后一轮与指定 entryId 重试）撞上 shell_undo：
      //    向所有订阅窗口广播权威 session_state(isRunning: false) 原子回滚前端乐观截断
      posted.length = 0;
      secondPosted.length = 0;
      await sessionManager.retry(rewindRaceId);
      const retryStates = posted.filter((m) => m.type === 'session_state' && m.sessionId === rewindRaceId);
      const secondRetryStates = secondPosted.filter((m) => m.type === 'session_state' && m.sessionId === rewindRaceId);
      expect(retryStates).toHaveLength(1);
      expect(secondRetryStates).toHaveLength(1);
      expect(retryStates[0]).toMatchObject({
        type: 'session_state',
        sessionId: rewindRaceId,
        isRunning: false,
        isCompacting: false,
        pendingTools: [],
        pendingPermissions: [],
      });
      expect(retryStates[0].messages).toEqual([
        expect.objectContaining({ role: 'user', entryId: opened!.entryIds[0] }),
        expect.objectContaining({ role: 'assistant', entryId: opened!.entryIds[1] }),
      ]);
      expect(secondRetryStates[0]).toEqual(retryStates[0]);

      posted.length = 0;
      await sessionManager.retry(rewindRaceId, undefined, opened!.entryIds[0]);
      const targetedRetryStates = posted.filter((m) => m.type === 'session_state' && m.sessionId === rewindRaceId);
      expect(targetedRetryStates).toHaveLength(1);
      expect(targetedRetryStates[0]).toMatchObject({
        type: 'session_state',
        sessionId: rewindRaceId,
        isRunning: false,
        isCompacting: false,
        pendingTools: [],
        pendingPermissions: [],
      });

      // 2. editMessage() 撞上 shell_undo：同样向全部订阅窗口广播权威 session_state(isRunning: false) 保留原始消息
      posted.length = 0;
      secondPosted.length = 0;
      await sessionManager.editMessage(rewindRaceId, opened!.entryIds[0], { text: 'edited question' });
      const editStates = posted.filter((m) => m.type === 'session_state' && m.sessionId === rewindRaceId);
      const secondEditStates = secondPosted.filter((m) => m.type === 'session_state' && m.sessionId === rewindRaceId);
      expect(editStates).toHaveLength(1);
      expect(secondEditStates).toHaveLength(1);
      expect(editStates[0]).toMatchObject({
        type: 'session_state',
        sessionId: rewindRaceId,
        isRunning: false,
        isCompacting: false,
        pendingTools: [],
        pendingPermissions: [],
      });
      expect(editStates[0].messages).toEqual([
        expect.objectContaining({
          role: 'user',
          content: [{ type: 'text', text: 'first question' }],
          entryId: opened!.entryIds[0],
        }),
        expect.objectContaining({
          role: 'assistant',
          content: [{ type: 'text', text: 'first reply' }],
          entryId: opened!.entryIds[1],
        }),
      ]);
      expect(secondEditStates[0]).toEqual(editStates[0]);
      expect(session.agent.state.messages).toHaveLength(2);

      // 3. 对照验证：若真有活跃对话轮（phase === 'running' 或 pendingStarts 持有），busy 拒绝不得额外广播 session_state
      posted.length = 0;
      session.phase = 'running';
      await sessionManager.retry(rewindRaceId);
      await sessionManager.editMessage(rewindRaceId, opened!.entryIds[0], { text: 'edited while running' });
      expect(posted.filter((m) => m.type === 'session_state')).toHaveLength(0);
      session.phase = 'idle';

      const pendingStarts = (sessionManager as unknown as { pendingStarts: Map<string, object> }).pendingStarts;
      pendingStarts.set(rewindRaceId, {});
      try {
        posted.length = 0;
        await sessionManager.retry(rewindRaceId);
        await sessionManager.editMessage(rewindRaceId, opened!.entryIds[0], { text: 'edited while pendingStart' });
        expect(posted.filter((m) => m.type === 'session_state')).toHaveLength(0);
      } finally {
        pendingStarts.delete(rewindRaceId);
      }

      // 4. 边界保护：若 shellUndoInFlight 尚未退出但会话已被移除（如并发删除），if (live) 安全空操作且不抛错
      internals.sessions.delete(rewindRaceId);
      posted.length = 0;
      await expect(sessionManager.retry(rewindRaceId)).resolves.toBeUndefined();
      await expect(sessionManager.editMessage(rewindRaceId, opened!.entryIds[0], { text: 'after delete' })).resolves.toBeUndefined();
      expect(posted.filter((m) => m.type === 'session_state')).toHaveLength(0);
      internals.sessions.set(rewindRaceId, session);

      undoGate.resolve();
      expect(await undoPromise).toMatchObject({ ok: true });
    } finally {
      undoGate.resolve();
      await undoPromise?.catch(() => undefined);
      clearViewing(extPort);
      clearViewing(secondPort);
      sessionManager.destroySession(rewindRaceId);
      await sessionStore.delete(rewindRaceId);
      await vfs.rm(`/workspaces/${rewindRaceId}`, { recursive: true, force: true });
    }
  });

  it('reconciles optimistic normal prompt during shell_undo so removeQueued and takeQueued leave UI unstranded', async () => {
    const promptRaceId = '00000000-0000-4000-8000-0000000000d8';
    const targetFile = `/workspaces/${promptRaceId}/work.txt`;
    await vfs.writeFile(targetFile, 'v0\n');
    const initialMessages: AgentMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'initial question' }], timestamp: 1 } as AgentMessage,
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'initial reply' }],
        timestamp: 2,
        stopReason: 'stop',
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
      } as unknown as AgentMessage,
    ];
    await sessionStore.createWithMessages(
      { id: promptRaceId, title: 'Undo Prompt Queue Reconciliation', provider: 'p', model: 'm', userInstructions: '', thinkingLevel: 'off' },
      initialMessages,
    );
    const opened = await sessionStore.open(promptRaceId);
    const { ctx } = await createSessionTools(promptRaceId, false);
    const session = Object.assign(fakeSession('idle'), {
      sessionId: promptRaceId,
      sessionCreated: true,
      compactingInTurn: false,
      tree: opened!.tree,
      treeChain: Promise.resolve(),
      committedCount: opened!.record.messages.length,
      entryIds: [...opened!.entryIds],
      toolCtx: ctx,
      permissionBridge: { getPending: () => undefined, cancel: vi.fn() },
    });
    (session.agent.state as { messages: AgentMessage[] }).messages = [...opened!.record.messages];
    internals.sessions.set(promptRaceId, session);

    const startPromptSpy = vi.spyOn(
      sessionManager as unknown as { startPrompt: (...args: unknown[]) => Promise<boolean> },
      'startPrompt',
    ).mockResolvedValue(true);

    const posted: Array<Record<string, unknown>> = [];
    const extPort = {
      sender: { id: fakeBrowser.runtime.id, url: fakeBrowser.runtime.getURL('sidepanel.html') },
      postMessage: vi.fn((m: Record<string, unknown>) => { posted.push(m); }),
    } as unknown as chrome.runtime.Port;
    addViewing(extPort, promptRaceId);

    const openGates: Array<() => void> = [];
    const pendingUndos: Array<Promise<unknown>> = [];
    const startHungUndo = async (callId: string, version: string) => {
      const args = { command: `echo ${version} > work.txt` };
      await ctx.runShell.gate.classify(args, callId, []);
      ctx.runShell.gate.approveExecution(callId);
      const res = await ctx.runShell.tool.execute(callId, args);
      const cpId = res.details.undoCheckpointId!;

      const gate = Promise.withResolvers<void>();
      openGates.push(() => gate.resolve());
      const origUndo = ctx.runShell.undoCheckpoint.bind(ctx.runShell);
      vi.spyOn(ctx.runShell, 'undoCheckpoint').mockImplementationOnce(async (id, opts) => {
        await gate.promise;
        return origUndo(id, opts);
      });
      const promise = sessionManager.undoShellCheckpoint(promptRaceId, cpId);
      pendingUndos.push(promise);
      return { gate, promise };
    };

    try {
      // 1. 普通 prompt（delivery === undefined）在 shell_undo 在途入队，随后在撤销结束前被 removeQueued 删除
      const undo1 = await startHungUndo('prompt-undo-1', 'v1');
      posted.length = 0;
      await expect(sessionManager.prompt(promptRaceId, 'queued then removed')).resolves.toBe(true);
      expect(startPromptSpy).not.toHaveBeenCalled();

      const stateIdx1 = posted.findIndex((m) => m.type === 'session_state' && m.sessionId === promptRaceId);
      const queueIdx1 = posted.findIndex((m) => m.type === 'queue_updated' && m.sessionId === promptRaceId);
      expect(stateIdx1).toBeGreaterThanOrEqual(0);
      expect(queueIdx1).toBeGreaterThan(stateIdx1);
      expect(posted[stateIdx1]).toMatchObject({
        type: 'session_state',
        sessionId: promptRaceId,
        isRunning: false,
        isCompacting: false,
        pendingTools: [],
        pendingPermissions: [],
      });
      expect(posted[stateIdx1].messages).toEqual([
        expect.objectContaining({ role: 'user', entryId: opened!.entryIds[0] }),
        expect.objectContaining({ role: 'assistant', entryId: opened!.entryIds[1] }),
      ]);
      expect(posted[queueIdx1]).toMatchObject({
        type: 'queue_updated',
        sessionId: promptRaceId,
        paused: false,
        queue: [expect.objectContaining({ text: 'queued then removed' })],
      });

      const [queuedToRemove] = sessionManager.getQueueState(promptRaceId).queue;
      expect(queuedToRemove?.text).toBe('queued then removed');
      sessionManager.removeQueued(promptRaceId, queuedToRemove.id);
      expect(sessionManager.getQueueState(promptRaceId).queue).toHaveLength(0);
      expect(posted.at(-1)).toMatchObject({
        type: 'queue_updated',
        sessionId: promptRaceId,
        paused: false,
        queue: [],
      });

      undo1.gate.resolve();
      expect(await undo1.promise).toMatchObject({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(startPromptSpy).not.toHaveBeenCalled();
      expect(sessionManager.isBusy(promptRaceId)).toBe(false);
      expect(sessionManager.hasActiveTurn(promptRaceId)).toBe(false);
      expect(posted.some((m) => m.type === 'agent_start')).toBe(false);

      // 2. 普通 prompt 在 shell_undo 在途入队，随后在撤销结束前被 takeQueued 取回编辑
      const undo2 = await startHungUndo('prompt-undo-2', 'v2');
      posted.length = 0;
      await expect(sessionManager.prompt(promptRaceId, 'queued then taken')).resolves.toBe(true);
      expect(startPromptSpy).not.toHaveBeenCalled();

      const stateIdx2 = posted.findIndex((m) => m.type === 'session_state' && m.sessionId === promptRaceId);
      const queueIdx2 = posted.findIndex((m) => m.type === 'queue_updated' && m.sessionId === promptRaceId);
      expect(stateIdx2).toBeGreaterThanOrEqual(0);
      expect(queueIdx2).toBeGreaterThan(stateIdx2);
      expect(posted[stateIdx2]).toMatchObject({
        type: 'session_state',
        sessionId: promptRaceId,
        isRunning: false,
        isCompacting: false,
        pendingTools: [],
        pendingPermissions: [],
      });
      expect(posted[stateIdx2].messages).toHaveLength(2);
      expect(posted[queueIdx2]).toMatchObject({
        type: 'queue_updated',
        sessionId: promptRaceId,
        paused: false,
        queue: [expect.objectContaining({ text: 'queued then taken' })],
      });

      const [queuedToTake] = sessionManager.getQueueState(promptRaceId).queue;
      expect(queuedToTake?.text).toBe('queued then taken');
      const taken = sessionManager.takeQueued(promptRaceId, queuedToTake.id);
      expect(taken?.text).toBe('queued then taken');
      expect(sessionManager.getQueueState(promptRaceId).queue).toHaveLength(0);
      expect(posted.at(-1)).toMatchObject({
        type: 'queue_updated',
        sessionId: promptRaceId,
        paused: false,
        queue: [],
      });

      undo2.gate.resolve();
      expect(await undo2.promise).toMatchObject({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(startPromptSpy).not.toHaveBeenCalled();
      expect(sessionManager.isBusy(promptRaceId)).toBe(false);
      expect(sessionManager.hasActiveTurn(promptRaceId)).toBe(false);
      expect(posted.some((m) => m.type === 'agent_start')).toBe(false);

      // 3. 对照与竞态保护：
      //    (a) 显式 delivery: 'queue' 不会产生前端乐观气泡，不广播多余 session_state；
      //    (b) 普通 prompt 在 prepare 悬挂期间若撤销已结束且新一轮已拉起（pendingStarts 持有），
      //        不得补发 isRunning: false 冲掉新轮状态；
      //    (c) 普通 prompt 在 prepare 悬挂期间若撤销已结束且队列为空（无活跃轮），
      //        仍应先推权威快照清乐观气泡，并经由 enqueueFollowUp 立即排空派发而不滞留队中。
      const undo3 = await startHungUndo('prompt-undo-3', 'v3');
      posted.length = 0;
      await expect(
        sessionManager.prompt(promptRaceId, 'earlier-queued', [], undefined, undefined, 'queue'),
      ).resolves.toBe(true);
      expect(posted.some((m) => m.type === 'session_state')).toBe(false);

      const prepareEntered = Promise.withResolvers<void>();
      const prepareGate = Promise.withResolvers<void>();
      const turnGate = Promise.withResolvers<boolean>();
      openGates.push(() => prepareGate.resolve());
      openGates.push(() => turnGate.resolve(true));
      startPromptSpy.mockReturnValueOnce(turnGate.promise);

      const slowPromptPromise = sessionManager.prompt(
        promptRaceId,
        'slow-prepare',
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          prepare: async () => {
            prepareEntered.resolve();
            await prepareGate.promise;
            return { text: 'slow-prepare', attachments: [], webMcpPage: undefined };
          },
        },
      );
      await prepareEntered.promise;

      // 撤销结束触发 drainIdleQueue 拉起 earlier-queued，此时 pendingStarts 有效但 phase 仍为 idle
      undo3.gate.resolve();
      expect(await undo3.promise).toMatchObject({ ok: true });
      await vi.waitFor(() => {
        expect(startPromptSpy).toHaveBeenCalledTimes(1);
      });
      expect(startPromptSpy.mock.calls[0][1]).toBe('earlier-queued');
      expect(sessionManager.hasActiveTurn(promptRaceId)).toBe(true);

      posted.length = 0;
      prepareGate.resolve();
      await expect(slowPromptPromise).resolves.toBe(true);
      expect(posted.some((m) => m.type === 'session_state')).toBe(false);
      expect(sessionManager.getQueueState(promptRaceId).queue.map((item) => item.text)).toEqual(['slow-prepare']);

      turnGate.resolve(true);
      await vi.waitFor(() => {
        expect(sessionManager.hasActiveTurn(promptRaceId)).toBe(false);
      });
      for (const item of sessionManager.getQueueState(promptRaceId).queue) {
        sessionManager.removeQueued(promptRaceId, item.id);
      }

      // (c) 空队列场景：撤销在 prepare 悬挂期间完成，prepare 返回后广播 session_state 并立即排空启动
      startPromptSpy.mockClear();
      const undo4 = await startHungUndo('prompt-undo-4', 'v4');
      const emptyPrepEntered = Promise.withResolvers<void>();
      const emptyPrepGate = Promise.withResolvers<void>();
      openGates.push(() => emptyPrepGate.resolve());

      const emptySlowPromise = sessionManager.prompt(
        promptRaceId,
        'slow-empty-queue',
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          prepare: async () => {
            emptyPrepEntered.resolve();
            await emptyPrepGate.promise;
            return { text: 'slow-empty-queue', attachments: [], webMcpPage: undefined };
          },
        },
      );
      await emptyPrepEntered.promise;

      undo4.gate.resolve();
      expect(await undo4.promise).toMatchObject({ ok: true });
      expect(sessionManager.isBusy(promptRaceId)).toBe(false);

      posted.length = 0;
      emptyPrepGate.resolve();
      await expect(emptySlowPromise).resolves.toBe(true);
      const stateIdx4 = posted.findIndex((m) => m.type === 'session_state' && m.sessionId === promptRaceId);
      const queueIdx4 = posted.findIndex((m) => m.type === 'queue_updated' && m.sessionId === promptRaceId);
      expect(stateIdx4).toBeGreaterThanOrEqual(0);
      expect(queueIdx4).toBeGreaterThan(stateIdx4);
      expect(posted[stateIdx4]).toMatchObject({ isRunning: false, isCompacting: false });
      await vi.waitFor(() => {
        expect(startPromptSpy).toHaveBeenCalledTimes(1);
      });
      expect(startPromptSpy.mock.calls[0][1]).toBe('slow-empty-queue');
      expect(sessionManager.getQueueState(promptRaceId).queue).toHaveLength(0);
    } finally {
      for (const resolve of openGates) resolve();
      await Promise.allSettled(pendingUndos);
      clearViewing(extPort);
      for (const item of sessionManager.getQueueState(promptRaceId).queue) {
        sessionManager.removeQueued(promptRaceId, item.id);
      }
      startPromptSpy.mockRestore();
      sessionManager.destroySession(promptRaceId);
      await sessionStore.delete(promptRaceId);
      await vfs.rm(`/workspaces/${promptRaceId}`, { recursive: true, force: true });
    }
  });

  it('watchToolConfig propagates virtualShellSettings toggles to live preamble.tools and <shell-execution> in order', async () => {
    const watchShellId = '00000000-0000-4000-8000-0000000000ce';
    const translate = vi.spyOn(fakeBrowser.i18n, 'getMessage').mockImplementation((key) => key);
    const discover = vi.spyOn(getMCPManager(), 'getAllTools').mockResolvedValue([]);
    const testModel = {
      id: 'watch-model',
      name: 'Watch',
      api: 'openai-completions',
      provider: 'openai',
      baseUrl: 'https://example.invalid',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000,
      maxTokens: 1_000,
    } as const;

    const { tools, ctx } = await createSessionTools(watchShellId);
    const session = Object.assign(fakeSession('idle'), {
      sessionId: watchShellId,
      toolsDeferred: false,
      preamble: { systemPrompt: 'Base prompt', tools },
      toolCtx: ctx,
    });
    internals.sessions.set(watchShellId, session);
    sessionManager.watchToolConfig();

    const waitForToolPresence = async (expected: boolean) => {
      await vi.waitFor(() => {
        expect(session.preamble.tools.some((tool: { name: string }) => tool.name === TOOL_RUN_SHELL)).toBe(expected);
      });
    };

    try {
      expect(session.preamble.tools.some((tool: { name: string }) => tool.name === TOOL_RUN_SHELL)).toBe(true);
      expect(requestPreamble(session.preamble, testModel as any).systemPrompt).toContain(RUN_SHELL_NOTE);

      // 1. 关闭开关 → watchToolConfig 触发刷新，从活跃会话 preamble 移除 run_shell 与 <shell-execution>
      await virtualShellSettings.setValue({ enabled: false, strictReadOnly: false });
      await waitForToolPresence(false);
      expect(requestPreamble(session.preamble, testModel as any).systemPrompt).not.toContain('<shell-execution>');

      // 2. 模拟快速连切且较早一次刷新更慢返回：后发的新状态（enabled=true）必须胜出
      const firstSlow = Promise.withResolvers<Awaited<ReturnType<ReturnType<typeof getMCPManager>['getAllTools']>>>();
      let calls = 0;
      discover.mockImplementation(async () => {
        calls += 1;
        if (calls === 1) return firstSlow.promise;
        return [];
      });
      await virtualShellSettings.setValue({ enabled: false, strictReadOnly: true });
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: false });
      await waitForToolPresence(true);
      firstSlow.resolve([]);
      await Promise.resolve();
      await Promise.resolve();
      expect(session.preamble.tools.some((tool: { name: string }) => tool.name === TOOL_RUN_SHELL)).toBe(true);
      expect(requestPreamble(session.preamble, testModel as any).systemPrompt).toContain(RUN_SHELL_NOTE);
    } finally {
      const watchers = sessionManager as unknown as {
        unwatchFollowUps?: () => void;
        mcpUnsubscribe?: () => void;
        browserMcpUnsubscribe?: () => void;
        searchEnginesUnwatch?: () => void;
        virtualShellSettingsUnwatch?: () => void;
        compactionSettingsUnwatch?: () => void;
      };
      watchers.virtualShellSettingsUnwatch?.();
      watchers.virtualShellSettingsUnwatch = undefined;
      watchers.searchEnginesUnwatch?.();
      watchers.searchEnginesUnwatch = undefined;
      watchers.compactionSettingsUnwatch?.();
      watchers.compactionSettingsUnwatch = undefined;
      watchers.mcpUnsubscribe?.();
      watchers.mcpUnsubscribe = undefined;
      watchers.browserMcpUnsubscribe?.();
      watchers.browserMcpUnsubscribe = undefined;
      watchers.unwatchFollowUps?.();
      watchers.unwatchFollowUps = undefined;
      sessionManager.destroySession(watchShellId);
      await Promise.resolve();
      await virtualShellSettings.setValue({ enabled: true, strictReadOnly: false });
      discover.mockRestore();
      translate.mockRestore();
    }
  });

  it('re-compacts the latest summary entry with a new focus using the original historical slice', async () => {
    const recompactId = '00000000-0000-4000-8000-0000000000cc';
    const u1 = { role: 'user', content: [{ type: 'text', text: '旧需求：保留接口错误码 ERR_429' }], timestamp: 1 } as AgentMessage;
    const a1 = {
      role: 'assistant',
      content: [{ type: 'text', text: '已记录 ERR_429' }],
      timestamp: 2,
      stopReason: 'stop',
      usage: { input: 200, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 220 },
    } as unknown as AgentMessage;
    const u2 = { role: 'user', content: [{ type: 'text', text: '最近轮问题' }], timestamp: 3 } as AgentMessage;
    const a2 = {
      role: 'assistant',
      content: [{ type: 'text', text: '最近轮回复' }],
      timestamp: 4,
      stopReason: 'stop',
      usage: { input: 300, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 320 },
    } as unknown as AgentMessage;
    const s1 = {
      role: 'compactionSummary',
      summary: '初版摘要（漏掉了错误码）',
      tokensBefore: 80_000,
      tokensAfter: 6_000,
      archivePaths: [`/workspaces/${recompactId}/.context-archive/tool-001-read_page-abc1234.txt`],
      timestamp: 5,
      retainedTail: [u2, a2],
    } as unknown as AgentMessage;

    await sessionStore.createWithMessages(
      { id: recompactId, title: 'Recompact Test', provider: 'p', model: 'm', userInstructions: '', thinkingLevel: 'off' },
      [u1, a1, u2, a2, s1],
    );
    const opened = await sessionStore.open(recompactId);
    const session = Object.assign(fakeSession('idle'), {
      sessionId: recompactId,
      sessionCreated: true,
      tree: opened!.tree,
      treeChain: Promise.resolve(),
      committedCount: opened!.record.messages.length,
      entryIds: [...opened!.entryIds],
      toolCtx: { getPendingRequests: () => [], dispose: vi.fn() },
      permissionBridge: { getPending: () => undefined, cancel: vi.fn() },
    });
    (session.agent.state as { messages: AgentMessage[] }).messages = [...opened!.record.messages];
    internals.sessions.set(recompactId, session);

    const summaryEntryId = opened!.entryIds[4];
    const summarizeSpy = vi.spyOn(internals, 'summarizeForPlan').mockImplementationOnce(
      async (...args: unknown[]) => {
        const plan = args[1] as { messagesToSummarize: AgentMessage[]; retainedTail: AgentMessage[]; tokensBefore: number };
        const focus = args[3] as string | undefined;
        return {
          role: 'compactionSummary',
          summary: `重压摘要(${focus})`,
          tokensBefore: plan.tokensBefore,
          tokensAfter: 5_200,
          durationMs: 420,
          focus,
          timestamp: Date.now() + 10,
          retainedTail: plan.retainedTail,
        };
      },
    );

    try {
      await sessionManager.compact(recompactId, {
        focus: '保留 ERR_429 错误码',
        recompactEntryId: summaryEntryId,
      });
      expect(summarizeSpy).toHaveBeenCalledOnce();
      const [, passedPlan, , passedFocus] = summarizeSpy.mock.calls[0] as unknown as [
        unknown,
        {
          messagesToSummarize: AgentMessage[];
          retainedTail: AgentMessage[];
          lastSummary: unknown;
          preservedArchivePaths?: string[];
        },
        unknown,
        string,
      ];
      expect(passedFocus).toBe('保留 ERR_429 错误码');
      expect(passedPlan.lastSummary).toBeNull();
      expect(passedPlan.messagesToSummarize).toHaveLength(2);
      expect(passedPlan.retainedTail).toHaveLength(2);
      expect(passedPlan.preservedArchivePaths).toEqual([
        `/workspaces/${recompactId}/.context-archive/tool-001-read_page-abc1234.txt`,
      ]);

      const latest = session.agent.state.messages.at(-1) as unknown as {
        role: string;
        summary?: string;
        focus?: string;
      };
      expect(latest.role).toBe('compactionSummary');
      expect(latest.summary).toBe('重压摘要(保留 ERR_429 错误码)');
      expect(latest.focus).toBe('保留 ERR_429 错误码');
    } finally {
      sessionManager.destroySession(recompactId);
      await sessionStore.delete(recompactId);
    }
  });
});
