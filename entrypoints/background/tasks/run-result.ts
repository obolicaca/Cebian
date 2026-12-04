import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { getAssistantText } from '@/lib/agent/message-helpers';
import { t } from '@/lib/i18n';

function runResult(messages: AgentMessage[]) {
  const answer = messages.at(-1);
  if (answer?.role === 'assistant' && (answer.stopReason === 'error' || answer.stopReason === 'aborted')) {
    throw new Error(answer.errorMessage || t('chat.scheduledTasks.noAnswer'));
  }
  // 工具可补正后重试；其他工具的成功不能抹掉这一项失败。
  const failures = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'toolResult') continue;
    if (message.isError) {
      const reason = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
      failures.set(message.toolName, reason || message.toolName);
    } else failures.delete(message.toolName);
  }
  if (failures.size) throw new Error([...failures.values()].join('\n'));
  if (answer?.role !== 'assistant') throw new Error(t('chat.scheduledTasks.noAnswer'));
  const result = getAssistantText(answer);
  if (!result.trim() || answer.stopReason !== 'stop') throw new Error(t('chat.scheduledTasks.noAnswer'));
  return result;
}

export { runResult };
