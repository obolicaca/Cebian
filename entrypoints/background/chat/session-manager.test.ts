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
import { vfs } from '@/lib/persistence/vfs';
import { taskDb } from '@/lib/persistence/task-db';
import { createSessionTools } from '@/lib/tools';
import { TOOL_ASK_USER, TOOL_MCP_SETUP } from '@/lib/tools/names';
import { sessionManager } from './session-manager';
import { appendSessionMessage, sessionStore } from './session-store';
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
