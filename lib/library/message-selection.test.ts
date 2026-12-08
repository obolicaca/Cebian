import { expect, it } from 'vitest';
import type { BroadcastMessage } from '@/lib/ipc/protocol';
import { favoriteSelection, projectFavoriteChoices } from './message-selection';

type Assistant = Extract<BroadcastMessage, { role: 'assistant' }>;

function assistant(entryId: string, content: Assistant['content'], stopReason: Assistant['stopReason']): Assistant {
  return {
    role: 'assistant', entryId, timestamp: 1, api: 'openai-completions', provider: 'openai', model: 'test',
    stopReason, content,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

const prompt: BroadcastMessage = { role: 'user', entryId: 'prompt', timestamp: 1, content: 'Make a file' };
const toolCall = assistant('call', [
  { type: 'thinking', thinking: 'Plan the file' },
  { type: 'toolCall', id: 'write', name: 'fs_create_file', arguments: {} },
], 'toolUse');
const result: BroadcastMessage = {
  role: 'toolResult', entryId: 'result', toolCallId: 'write', toolName: 'fs_create_file',
  isError: false, timestamp: 2, content: [{ type: 'text', text: 'File saved' }],
};
const final = assistant('final', [{ type: 'text', text: 'Here is the file' }], 'stop');

it('offers a single AI choice and saves the complete tool-backed reply in original order', () => {
  const check = assistant('check', [{ type: 'toolCall', id: 'read', name: 'fs_read_file', arguments: {} }], 'toolUse');
  const read: BroadcastMessage = { ...result, entryId: 'read-result', toolCallId: 'read', toolName: 'fs_read_file' };
  const messages = [prompt, toolCall, result, check, read, final];
  const choices = projectFavoriteChoices(messages, false);
  expect(choices.map(choice => choice.anchors)).toEqual([['prompt'], ['call', 'check', 'final']]);
  expect(choices[1].anchors).toContain('final');
  const snapshot = favoriteSelection(messages, [choices[1]]);
  expect(snapshot.anchors).toEqual(['call', 'check', 'final']);
  expect(snapshot.messages.map(message => message.role)).toEqual(['assistant', 'toolResult', 'assistant', 'toolResult', 'assistant']);
  expect(snapshot.messages[0]).toMatchObject({ content: toolCall.content });
  expect(snapshot.messages[4]).toMatchObject({ content: final.content });
});

it('keeps older replies selectable and excludes the currently running response', () => {
  const followUp: BroadcastMessage = { ...prompt, entryId: 'next' };
  const pending = assistant('pending', [{ type: 'thinking', thinking: 'Checking' }], 'toolUse');
  const choices = projectFavoriteChoices([prompt, toolCall, result, final, followUp, pending], true);
  expect(choices.map(choice => choice.anchors)).toEqual([['prompt'], ['call', 'final'], ['next']]);
  expect(projectFavoriteChoices([prompt, toolCall], false).map(choice => choice.anchors)).toEqual([['prompt']]);
});
