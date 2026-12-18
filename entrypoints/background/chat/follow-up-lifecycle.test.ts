import 'fake-indexeddb/auto';
import { taskActivity } from '@/lib/agent/task-activity';
import { afterEach, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import { autoTitleSettings, followUpSettings } from '@/lib/persistence/storage';
import { followUpStore } from '@/lib/persistence/follow-up-store';
import * as credentials from '../providers/credentials';

import { sessionManager } from './session-manager';
import { chatClientHandlers } from './client-handlers';
import { sessionStore } from './session-store';
import * as factory from '../agent/factory';
import { generateFollowUpSuggestion } from './follow-up-generator';
import { addViewing, clearViewing } from './viewers';

vi.mock('../agent/prompt-composer', () => ({ composeUserMessage: async (s: string) => s, composeSystemPrompt: async () => 'system' }));
vi.mock('../providers/credentials', () => ({ resolveProviderApiKey: async () => 'test' }));
vi.mock('./follow-up-generator', () => ({ generateFollowUpSuggestion: vi.fn(async () => ({ text: 'Next?', usedMemory: false })) }));

const model = getBuiltinModels('openai')[0];
const id = '00000000-0000-4000-8000-000000000044';
const postMessage = vi.fn();
const viewer = { postMessage } as unknown as chrome.runtime.Port;

async function start(origin?: 'task', firstTool?: 'run_code' | 'ask_user') {
  vi.spyOn(chrome.i18n, 'getMessage').mockImplementation(key => key);

  addViewing(viewer, id);
  await autoTitleSettings.setValue({ enabled: false, model: null });
  await sessionStore.create({ id, model: model.id, provider: model.provider, title: 'Test', userInstructions: '', thinkingLevel: 'off', origin });
  const original = factory.createCebianAgent;
  const first = Promise.withResolvers<void>();
  const streaming = Promise.withResolvers<void>();
  vi.spyOn(factory, 'createCebianAgent').mockImplementation(options => {
    const agent = original(options);
    let tool = firstTool;
    agent.streamFunction = () => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: 'assistant', content: [{ type: 'text', text: 'Answer' }], model: model.id, provider: model.provider, api: model.api,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: Date.now(), stopReason: 'stop',
      };
      if (tool) {
        message.stopReason = 'toolUse';
        message.content = [{
          type: 'toolCall', id: 'call-1', name: tool, arguments: tool === 'ask_user'
            ? { questions: [{ id: 'q', question: 'Continue?' }] } : { language: 'javascript', code: '1 + 1' }
        }];
        tool = undefined;
      }
      streaming.resolve();
      void first.promise.then(() => {
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message });
      });
      return stream;
    };
    return agent;
  });
  const run = sessionManager.prompt(id, 'First question');
  await Promise.race([streaming.promise, run.then(() => { throw new Error('No provider request'); })]);
  return { first, run };
}

afterEach(async () => {
  clearViewing(viewer);
  sessionManager.destroySession(id);
  await sessionStore.delete(id);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('generates only for the last queued prompt and consumes the suggestion once across windows', async () => {
  const { first, run } = await start();
  await sessionManager.prompt(id, 'Queued question', [], undefined, undefined, 'queue');
  first.resolve();
  await run;
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'follow_up_suggestion', suggestion: expect.objectContaining({ text: 'Next?' }) })));
  expect(generateFollowUpSuggestion).toHaveBeenCalledTimes(1);
  const messages = vi.mocked(generateFollowUpSuggestion).mock.calls[0][0].messages;
  expect(messages.filter(m => m.role === 'user')).toHaveLength(2);
  const sourceEntryId = sessionManager.getSessionState(id)!.messages.at(-1)!.entryId!;
  const secondPost = vi.fn();
  const secondViewer = { postMessage: secondPost } as unknown as chrome.runtime.Port;
  addViewing(secondViewer, id);
  try {
    const consume = chatClientHandlers.consume_follow_up_suggestion!;
    const request = { type: 'consume_follow_up_suggestion' as const, sessionId: id, sourceEntryId };
    await Promise.all([
      consume(viewer, { ...request, requestId: 'one', action: 'accept' }),
      consume(secondViewer, { ...request, requestId: 'two', action: 'dismiss' }),
    ]);
    const acks = [...postMessage.mock.calls, ...secondPost.mock.calls]
      .map(([message]) => message).filter(message => message.type === 'follow_up_consumed');
    expect(acks.map(reply => reply.applied).sort()).toEqual([false, true]);
    const hidden = { type: 'follow_up_suggestion', sessionId: id, suggestion: null };
    expect(postMessage).toHaveBeenCalledWith(hidden);
    expect(secondPost).toHaveBeenCalledWith(hidden);
  } finally {
    clearViewing(secondViewer);
  }
});

it('scheduled task completion emits no follow-up request', async () => {
  const { first, run } = await start('task');
  first.resolve();
  await run;
  expect(sessionManager.getSessionState(id)?.messages.at(-1)).toMatchObject({ role: 'assistant', stopReason: 'stop' });
  expect(generateFollowUpSuggestion).not.toHaveBeenCalled();
});

it.each(['ask_user', 'run_code'] as const)('waits for %s to resolve before requesting a follow-up', async tool => {
  const { first, run } = await start(undefined, tool);
  expect(taskActivity.snapshot()).toMatchObject([{ sessionId: id, status: 'running' }]);
  first.resolve();
  if (tool === 'ask_user') {
    await vi.waitFor(() => expect(sessionManager.getSessionState(id)?.pendingTools).toHaveLength(1));
    expect(taskActivity.snapshot()[0].status).toBe('answer');
    expect(generateFollowUpSuggestion).not.toHaveBeenCalled();
    sessionManager.resolveTool(id, tool, { answers: { q: { selected: [], free_text: 'yes', skipped: false } } });
  } else {
    await vi.waitFor(() => expect(sessionManager.getSessionState(id)?.pendingPermissions).toHaveLength(1));
    expect(taskActivity.snapshot()[0].status).toBe('approval');
    expect(generateFollowUpSuggestion).not.toHaveBeenCalled();
    const request = sessionManager.getSessionState(id)!.pendingPermissions[0];
    sessionManager.resolvePermission(id, request.toolCallId, 'denied', request.requestId);
  }
  expect(taskActivity.snapshot()[0].status).toBe('running');
  await run;
  expect(taskActivity.snapshot()).toEqual([]);
  await vi.waitFor(() => expect(generateFollowUpSuggestion).toHaveBeenCalledOnce());
});

it('an explicit stop while the main provider is pending suppresses a late successful reply', async () => {
  const { first, run } = await start();
  const stopped = sessionManager.cancel(id, { advanceQueue: true });
  first.resolve();
  await Promise.all([stopped, run]);
  expect(generateFollowUpSuggestion).not.toHaveBeenCalled();
});

it('keeps sibling replies independent across a retry, branch switch and cold subscription', async () => {
  const { first, run } = await start();
  first.resolve();
  await run;
  const original = sessionManager.getSessionState(id)!.messages.at(-1)!.entryId!;
  const available = (sourceEntryId: string) => ({
    type: 'follow_up_suggestion', sessionId: id,
    suggestion: { sourceEntryId, text: 'Next?' }
  });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(available(original)));
  await sessionManager.retry(id);
  const retry = sessionManager.getSessionState(id)!.messages.at(-1)!.entryId!;
  expect(retry).not.toBe(original);
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(available(retry)));
  expect(await sessionManager.followUps.consume({ sessionId: id, sourceEntryId: original }, 'accept')).toBe(false);
  await sessionManager.switchBranch(id, original);
  await sessionManager.cancel(id);
  postMessage.mockClear();
  const project = vi.spyOn(sessionStore, 'open');
  await chatClientHandlers.subscribe!(viewer, { type: 'subscribe', sessionId: id });
  await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(available(original)));
  expect(generateFollowUpSuggestion).toHaveBeenCalledTimes(2);
  expect(project).toHaveBeenCalledTimes(1);
});

it('deleting the source reply removes its persisted follow-up text', async () => {
  const { first, run } = await start();
  first.resolve();
  await run;
  const sourceEntryId = sessionManager.getSessionState(id)!.messages.at(-1)!.entryId!;
  const key = { sessionId: id, sourceEntryId };
  await vi.waitFor(async () => expect(await followUpStore.read(key)).toMatchObject({ text: 'Next?' }));
  expect(await sessionManager.deleteMessage(id, sourceEntryId)).toBe(true);
  expect(await followUpStore.read(key)).toBeNull();
});

it.each(['missing', 'uncredentialed'] as const)('keeps conversation data away from the main model when a dedicated model is %s', async scenario => {
  const dedicated = getBuiltinModels('anthropic')[0];
  const target = { provider: dedicated.provider, modelId: scenario === 'missing' ? 'gone' : dedicated.id };
  await followUpSettings.setValue({ enabled: true, model: target });
  const key = vi.spyOn(credentials, 'resolveProviderApiKey').mockImplementation(async provider =>
    provider === dedicated.provider ? undefined : 'main-key');
  const completion = vi.spyOn(sessionManager.followUps, 'complete');
  try {
    const { first, run } = await start();
    first.resolve();
    await run;
    expect(completion).toHaveBeenCalledOnce();
    await completion.mock.results[0].value;
    expect(generateFollowUpSuggestion).not.toHaveBeenCalled();
  } finally {
    key.mockRestore();
    await followUpSettings.setValue({ enabled: true, model: null });
  }
});
