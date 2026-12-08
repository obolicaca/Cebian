import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { loadHistoryConversation } from '@/lib/agent/history-reference';
import { extractComposerDisplay, extractUserText } from '@/lib/agent/message-helpers';
import { lastSelectedThinkingLevel, type ThinkingLevel } from '@/lib/persistence/storage';
import { taskDb } from '@/lib/persistence/task-db';
import type { TaskAction, TaskInput } from '@/lib/tasks/types';
import { chatClientHandlers } from '../chat/client-handlers';
import { sessionStore } from '../chat/session-store';
import { registerAutomaticTasks } from './register';

const mocks = vi.hoisted(() => ({
  prompt: vi.fn(),
  getSessionState: vi.fn(),
  isUsableModel: vi.fn(),
}));
vi.mock('../chat/session-manager', () => ({
  sessionManager: {
    prompt: mocks.prompt,
    followUps: { refresh: vi.fn(async () => {}) },
    getSessionState: mocks.getSessionState,
    getQueueState: () => ({}),
    pushStoredContextUsage: vi.fn(),
  },
}));
vi.mock('./approval', () => ({ registerTaskApprovals: async () => {}, handleRunControl: vi.fn() }));
vi.mock('@/lib/i18n', () => ({ t: (key: string) => key, initI18n: async () => {} }));
vi.mock('@/lib/providers/usable-models', () => ({ isUsableModel: mocks.isUsableModel }));

afterEach(async () => {
  for (const run of await taskDb.runs.toArray()) {
    if (run.sessionId) await sessionStore.delete(run.sessionId);
  }
  await Promise.all(taskDb.tables.map(table => table.clear()));
  mocks.getSessionState.mockReset();
  vi.restoreAllMocks();
});

function registerActions() {
  const messageSpy = vi.spyOn(chrome.runtime.onMessage, 'addListener').mockImplementation(() => {});
  registerAutomaticTasks();
  const [[listener]] = messageSpy.mock.calls;
  const sender = { id: chrome.runtime.id, url: chrome.runtime.getURL('/sidepanel.html') };
  return function send(action: TaskAction) {
    return new Promise<{ ok: boolean; id: string }>(resolve =>
      listener({ kind: 'cebian:task-action', ...action }, sender, resolve),
    );
  };
}

it.each(['model', 'page', 'skill'] as const)('opens the original conversation after %s preflight fails', async failure => {
  mocks.prompt.mockReset();
  if (failure === 'skill') mocks.prompt.mockRejectedValueOnce(new Error('Skill unavailable'));
  mocks.isUsableModel.mockReturnValue(failure !== 'model');
  const createTab = vi.spyOn(chrome.tabs, 'create').mockRejectedValue(new Error('Unable to open task page'));
  const send = registerActions();

  const input: TaskInput = {
    name: 'Read the task page',
    instruction: 'Summarize the original input',
    targetUrl: failure === 'skill' ? undefined : 'https://example.org/task',
    approvalPolicy: 'assist',
    thinkingLevel: 'off',
    model: { provider: 'test', modelId: 'example' },
    schedule: { kind: 'once', when: Date.now() + 60_000, zone: 'UTC' },
    attachments: [{ type: 'image', source: 'upload', data: 'YQ==', mimeType: 'image/png' }],
    composerDisplay: { text: 'Summarize the original input', references: [] },
    slashPrompts: [{ name: 'brief', body: 'Be brief.' }],
  };
  const saved = await send({ action: 'save', input });
  expect(saved.ok).toBe(true);
  const started = await send({ action: 'run', id: saved.id });
  expect(started.ok).toBe(true);
  const run = await vi.waitFor(async () => {
    const row = await taskDb.runs.get(started.id);
    expect(row).toMatchObject({
      status: 'failed',
      result: failure === 'model' ? 'errors.modelUnavailable' : failure === 'skill' ? 'Skill unavailable' : 'Unable to open task page',
    });
    return row!;
  });

  expect(createTab).toHaveBeenCalledTimes(failure === 'page' ? 1 : 0);
  expect(mocks.prompt).toHaveBeenCalledTimes(failure === 'skill' ? 1 : 0);
  expect(run.sessionId).toBeDefined();
  const conversation = await loadHistoryConversation(run.sessionId!);
  if (failure !== 'skill') expect(conversation?.title).toBe(input.name);
  expect(conversation?.messages).toHaveLength(1);
  const message = conversation?.messages[0];
  if (message?.role !== 'user') throw new Error('Expected to open the original user message');
  expect(extractUserText(message)).toBe(input.instruction);
  expect(extractComposerDisplay(message)).toEqual(input.composerDisplay);
  expect(message).toMatchObject({ content: [
    { type: 'text', text: expect.stringContaining('<slash-prompt name="brief">') },
    { type: 'image', data: 'YQ==', mimeType: 'image/png' },
  ] });
  expect(await sessionStore.open(run.sessionId!)).toMatchObject({
    record: { model: input.model.modelId, thinkingLevel: 'off', approvalPolicy: input.approvalPolicy, origin: 'task' },
  });

  const postMessage = vi.fn();
  const port = { postMessage } as unknown as chrome.runtime.Port;
  const sessionId = run.sessionId!;
  try {
    await chatClientHandlers.subscribe!(port, { type: 'subscribe', sessionId });
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'session_loaded',
      sessionId,
      session: expect.objectContaining({
        messages: [expect.objectContaining({ ...message, entryId: expect.any(String) })],
      }),
    }));
  } finally {
    await chatClientHandlers.unsubscribe!(port, { type: 'unsubscribe' });
  }
});

it('keeps task management available when one alarm cannot be restored', async () => {
  const model = { provider: 'test', modelId: 'test' };
  const when = Date.now() + 60_000;
  const schedule = { kind: 'once', when, zone: 'UTC' } as const;
  await taskDb.tasks.put({id:'alarm-fails',name:'pending',instruction:'read',model,schedule,approvalPolicy:'ask',
    createdAt:Date.now(), enabled:true,nextAt:when});
  const create = vi.spyOn(chrome.alarms,'create').mockRejectedValueOnce(new Error('temporarily unavailable'));
  const messages = vi.spyOn(chrome.runtime.onMessage, 'addListener').mockImplementation(() => {});
  registerAutomaticTasks();
  const [[listener]] = messages.mock.calls;
  const reply = await new Promise(resolve => listener({
    kind:'cebian:task-action',action:'toggle',id:'alarm-fails',enabled:false,
  }, { id:chrome.runtime.id,url:chrome.runtime.getURL('/sidepanel.html') },resolve));
  expect(reply).toMatchObject({ok:true});
  expect(create).toHaveBeenCalledWith('cebian:task-resync', {delayInMinutes:1});
  expect((await taskDb.tasks.get('alarm-fails'))?.enabled).toBe(false);
});


it.each([
  { lastTool: 'list', status: 'failed', unread: true, result: 'Page unavailable' },
  { lastTool: 'read', status: 'success', unread: false, result: 'Final reply' },
])('persists $status when $lastTool succeeds after read fails', async ({ lastTool, status, unread, result }) => {
  mocks.isUsableModel.mockReturnValue(true);
  mocks.prompt.mockResolvedValue(true);
  mocks.getSessionState.mockReturnValue({ messages: [
    { role: 'toolResult', toolName: 'read', toolCallId: 'call-1', isError: true,
      content: [{ type: 'text', text: 'Page unavailable' }] },
    { role: 'toolResult', toolName: lastTool, toolCallId: 'call-2', isError: false,
      content: [{ type: 'text', text: 'ok' }] },
    { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Final reply' }] },
  ] });
  const send = registerActions();
  const saved = await send({ action: 'save', input: {
    name: 'Read report', instruction: 'Read the report', model: { provider: 'test', modelId: 'example' },
    approvalPolicy: 'ask', schedule: { kind: 'once', when: Date.now() + 60000, zone: 'UTC' },
  } });
  expect(saved.ok).toBe(true);
  const started = await send({ action: 'run', id: saved.id });
  expect(started.ok).toBe(true);
  await vi.waitFor(async () => {
    expect(await taskDb.runs.get(started.id)).toMatchObject({ status, unread, result });
  });
});

it('snapshots the saved thinking rule and resolves follow mode anew for each message', async () => {
  mocks.isUsableModel.mockReturnValue(true);
  mocks.prompt.mockReset().mockResolvedValue(true);
  mocks.getSessionState.mockReturnValue({ messages: [
    { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done' }] },
  ] });
  const send = registerActions();
  const input: TaskInput = {
    name: 'Thinking', instruction: 'Answer', model: { provider: 'test', modelId: 'example' },
    approvalPolicy: 'ask', schedule: { kind: 'once', when: Date.now() + 60_000, zone: 'UTC' },
  };
  const saved = await send({ action: 'save', input });
  expect(saved.ok).toBe(true);
  async function run(expected: ThinkingLevel, rule?: ThinkingLevel) {
    const started = await send({ action: 'run', id: saved.id });
    expect(started.ok).toBe(true);
    const row = await vi.waitFor(async () => {
      const row = await taskDb.runs.get(started.id);
      expect(row?.status).toBe('success');
      return row!;
    });
    expect(row.thinkingLevel).toBe(rule);
    expect((await taskDb.runInputs.get(row.id))?.input.thinkingLevel).toBe(rule);
    expect((await sessionStore.open(row.sessionId!))?.record.thinkingLevel).toBe(expected);
    expect(mocks.prompt.mock.lastCall?.[3]).toMatchObject({ model: input.model, thinkingLevel: expected });
    return row.id;
  }
  const previous = await lastSelectedThinkingLevel.getValue();
  try {
    await lastSelectedThinkingLevel.setValue('low');
    await run('low');
    await lastSelectedThinkingLevel.setValue('high');
    await run('high');
    expect((await send({ action: 'save', id: saved.id, input: { ...input, thinkingLevel: 'ultra' } })).ok).toBe(true);
    const fixedRunId = await run('ultra', 'ultra');
    // 扩展消息的运行时输入可能与静态类型不符。
    const invalid = { ...input, thinkingLevel: 'automatic' } as unknown as TaskInput;
    expect((await send({ action: 'save', id: saved.id, input: invalid })).ok).toBe(false);
    expect((await taskDb.tasks.get(saved.id))?.thinkingLevel).toBe('ultra');
    expect((await send({ action: 'save', id: saved.id, input })).ok).toBe(true);
    await run('high');
    expect((await taskDb.runInputs.get(fixedRunId))?.input.thinkingLevel).toBe('ultra');
    expect((await taskDb.runs.get(fixedRunId))?.thinkingLevel).toBe('ultra');
  } finally {
    await lastSelectedThinkingLevel.setValue(previous);
  }
});
