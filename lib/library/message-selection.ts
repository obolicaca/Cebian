import { getToolCalls } from '@/lib/agent/message-helpers';
import { isPermissionRequest } from '@/lib/agent/tool-permissions';
import type { BroadcastMessage } from '@/lib/ipc/protocol';

type Assistant = Extract<BroadcastMessage, { role: 'assistant' }>;

interface FavoriteChoice {
  id: string;
  role: 'user' | 'assistant';
  anchors: string[];
  messages: BroadcastMessage[];
}

function projectFavoriteChoices(messages: readonly BroadcastMessage[], isRunning: boolean): FavoriteChoice[] {
  const choices: FavoriteChoice[] = [];
  const repliesByCall = new Map<string, FavoriteChoice>();
  const completedCalls = new Set(messages.flatMap(message =>
    message.role === 'toolResult' && message.entryId ? [message.toolCallId] : [],
  ));
  const requiredCalls = new Map<FavoriteChoice, string[]>();
  let reply: FavoriteChoice | undefined;
  let lastAssistant: Assistant | undefined;

  for (const message of messages) {
    if (message.role === 'user') {
      reply = undefined;
      lastAssistant = undefined;
      if (message.entryId) choices.push({
        id: message.entryId, role: 'user', anchors: [message.entryId], messages: [message],
      });
      continue;
    }

    if (message.role === 'assistant') {
      // A tool continuation belongs to the same reply until the model returns a terminal response.
      if (lastAssistant && lastAssistant.stopReason !== 'toolUse' && !getToolCalls(lastAssistant).length) reply = undefined;
      lastAssistant = message;
      if (!message.entryId) continue;
      if (!reply) {
        reply = { id: message.entryId, role: 'assistant', anchors: [], messages: [] };
        choices.push(reply);
      }
      reply.anchors.push(message.entryId);
      reply.messages.push(message);
      for (const call of getToolCalls(message)) {
        repliesByCall.set(call.id, reply);
        if (message.stopReason === 'aborted' || message.stopReason === 'error') continue;
        const required = requiredCalls.get(reply) ?? [];
        required.push(call.id);
        requiredCalls.set(reply, required);
      }
    } else if (message.role === 'toolResult' || isPermissionRequest(message)) {
      repliesByCall.get(message.toolCallId)?.messages.push(message);
    }
  }

  return choices.filter(choice =>
    (choice !== reply || !isRunning) && (requiredCalls.get(choice)?.every(id => completedCalls.has(id)) ?? true));
}

function favoriteSelection(messages: readonly BroadcastMessage[], choices: readonly FavoriteChoice[]) {
  const included = new Set(choices.flatMap(choice => choice.messages));
  return {
    anchors: choices.flatMap(choice => choice.anchors),
    messages: messages.filter(message => included.has(message)).map(({ entryId: _entryId, ...message }) => message),
  };
}

export { favoriteSelection, projectFavoriteChoices };
export type { FavoriteChoice };
