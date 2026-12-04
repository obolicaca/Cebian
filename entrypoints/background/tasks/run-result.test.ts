import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';
import { runResult } from './run-result';

vi.mock('@/lib/i18n', () => ({t: (key: string) => key}));
const reply: AssistantMessage = {
  role:'assistant', timestamp:3, api:'openai-completions', provider:'test', model:'test',
  stopReason:'stop', content:[{type:'text',text:'Reply'}],
  usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
};
function tool(toolName: string, isError: boolean): ToolResultMessage {
  return {role:'toolResult',timestamp:2,toolName,toolCallId:toolName,isError,
    content:[{type:'text',text:isError ? 'Cannot read page' : 'ok'}]};
}
it('keeps tool failures visible even when the assistant explains them normally', () => {
  expect(() => runResult([tool('read',true)])).toThrow('Cannot read page');
  expect(() => runResult([tool('read',true),tool('list',false),reply])).toThrow('Cannot read page');
  expect(runResult([tool('read',true),tool('read',false),reply])).toBe('Reply');
});
it('records an interrupted or truncated assistant reply as incomplete', () => {
  expect(() => runResult([{...reply,stopReason:'aborted',errorMessage:'cancelled'}])).toThrow('cancelled');
  expect(() => runResult([{...reply,stopReason:'length'}])).toThrow();
});
