import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, Model } from '@earendil-works/pi-ai';
import { complete } from '@earendil-works/pi-ai/compat';
import { beforeEach, expect, it, vi } from 'vitest';
import { vfs } from '@/lib/persistence/vfs';

import { buildUserProfileBlock, scanMemoryIndex } from '@/lib/memory/index-scan';
import { generateFollowUpSuggestion } from './follow-up-generator';

vi.mock('@/lib/persistence/vfs', () => ({ vfs: { readFile: vi.fn() } }));

vi.mock('@earendil-works/pi-ai/compat', () => ({ complete: vi.fn() }));
vi.mock('@/lib/memory/index-scan', () => ({ buildUserProfileBlock: vi.fn(), scanMemoryIndex: vi.fn() }));

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const model: Model<'openai-completions'> = {
  id: 'test', name: 'Test', api: 'openai-completions', provider: 'openai', baseUrl: 'https://example.test',
  reasoning: false, input: ['text'], cost, contextWindow: 8192, maxTokens: 4096,
};
const user = (content: string): AgentMessage => ({ role: 'user', content, timestamp: 1 });
function reply(text: string): AssistantMessage {
  return { role: 'assistant', content: [{ type: 'text', text }], api: model.api, provider: model.provider,
    model: model.id, usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } }, timestamp: 2, stopReason: 'stop' };
}
const options = { model, apiKey: 'test-key', signal: new AbortController().signal, memoryEnabled: false };
const messages = [user('<memories>private-note</memories>\n<user-request>Compare caching policies</user-request>'), reply('Use Redis for expiry.')];
function prompt() {
  return JSON.stringify(vi.mocked(complete).mock.calls[0][1].messages);
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(complete).mockResolvedValue(reply('  How can I set the TTL?  '));
  vi.mocked(buildUserProfileBlock).mockResolvedValue('');
  vi.mocked(scanMemoryIndex).mockResolvedValue([]);
});

it('sends the visible exchange to the chosen provider and returns one editable question', async () => {
  expect(await generateFollowUpSuggestion({ ...options, messages })).toEqual({ text: 'How can I set the TTL?', usedMemory: false });
  expect(complete).toHaveBeenCalledWith(model, expect.anything(), expect.objectContaining({ apiKey: options.apiKey, signal: options.signal }));
  expect(prompt()).toContain('Compare caching policies');
  expect(prompt()).toContain('Use Redis for expiry.');
  expect(prompt()).not.toContain('private-note');
  expect(buildUserProfileBlock).not.toHaveBeenCalled();
  expect(scanMemoryIndex).not.toHaveBeenCalled();
});

it('keeps recent dialogue for short follow-ups while omitting tool output, scratch text and incomplete envelopes', async () => {
  const scratch = { ...reply('private scratch'), stopReason: 'toolUse' as const };
  const tool: AgentMessage = { role: 'toolResult', toolCallId: 't', toolName: 'read', isError: false, timestamp: 1,
    content: [{ type: 'text', text: 'private tool result' }] };
  await generateFollowUpSuggestion({ ...options, messages: [
    ...messages, user('<context>private page</context>'), scratch, tool,
    reply('Try a TTL of 30 seconds.'), user('Why?'), reply('Because stale entries are evicted.'),
  ] });
  expect(prompt()).toContain('Try a TTL of 30 seconds.');
  expect(prompt()).toContain('Why?');
  expect(prompt()).not.toMatch(/private/);
});

it('includes the profile and at most three relevant stored memory excerpts selected for this turn', async () => {
  const names = ['缓存', '缓存失效', '缓存配置', '缓存策略', '旅行'];
  vi.mocked(buildUserProfileBlock).mockResolvedValue('Prefers compact examples');
  vi.mocked(scanMemoryIndex).mockResolvedValue(names.map(name => ({ name, description: name, filePath: `~/.cebian/memories/${name}.md`, mtimeMs: 0 })));
  vi.mocked(vfs.readFile).mockImplementation(async path => new TextEncoder().encode(`Saved excerpt for ${path} ${'x'.repeat(5000)}`));
  const result = await generateFollowUpSuggestion({ ...options, messages: [user('如何配置缓存策略？'), reply('可以使用缓存失效策略。')], memoryEnabled: true });
  expect(result?.usedMemory).toBe(true);
  expect(prompt()).toContain('Prefers compact examples');
  expect(prompt().match(/Saved excerpt/g)).toHaveLength(3);
  expect(prompt()).not.toMatch(/旅行|x{1000}/);
  expect(vfs.readFile).toHaveBeenCalledTimes(3);
});

it.each(['   ', '...', 'How do I start?\nWhere can I learn more?', 'How? Why?', 'I cannot suggest a question.', '1. What happens next?', '```What next?```'])('discards unusable provider output %j', async output => {
  vi.mocked(complete).mockResolvedValue(reply(output));
  await expect(generateFollowUpSuggestion({ ...options, messages })).resolves.toBeNull();
});

it('returns null on a failed provider call, even when the provider returns partial text', async () => {
  vi.mocked(complete).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...reply('What now?'), stopReason: 'error' })
    .mockResolvedValueOnce({ ...reply('What now?'), stopReason: 'aborted' });
  for (let i = 0; i < 3; i++) await expect(generateFollowUpSuggestion({ ...options, messages })).resolves.toBeNull();
  expect(complete).toHaveBeenCalledTimes(3);
});

it('skips work on pre-abort and discards a late completion that ignored cancellation', async () => {
  const controller = new AbortController();
  vi.mocked(complete).mockImplementationOnce(async () => {
    controller.abort();
    return reply('What happens next?');
  });
  const params = { ...options, messages, signal: controller.signal };
  await expect(generateFollowUpSuggestion(params)).resolves.toBeNull();
  await expect(generateFollowUpSuggestion({ ...params, memoryEnabled: true })).resolves.toBeNull();
  expect(scanMemoryIndex).not.toHaveBeenCalled();
  expect(complete).toHaveBeenCalledTimes(1);
});

it('keeps a suggestion conversation-only when enabled memory shares just grammatical words', async () => {
  vi.mocked(scanMemoryIndex).mockResolvedValue([{ name: 'Cucumbers', description: 'How to grow them in a greenhouse', filePath: 'cucumbers.md', mtimeMs: 0 }]);
  vi.mocked(vfs.readFile).mockResolvedValue(new TextEncoder().encode('private garden notes'));
  const result = await generateFollowUpSuggestion({ ...options, memoryEnabled: true, messages: [user('How to configure Redis in production?'), reply('Set a TTL.')] });
  expect(result?.usedMemory).toBe(false);
  expect(vfs.readFile).not.toHaveBeenCalled();
});

it('leaves space for reasoning before the short visible question', async () => {
  vi.mocked(complete).mockImplementationOnce(async (_model, _context, config) =>
    (config?.maxTokens ?? 0) >= 1024 ? reply('What happens next?') : { ...reply(''), stopReason: 'length' });
  expect((await generateFollowUpSuggestion({ ...options, messages }))?.text).toBe('What happens next?');
});

it.each([
  ['“能具体说说怎样判断是脚本阻塞吗？”', '能具体说说怎样判断是脚本阻塞吗？'],
  ['能给我看一个例子吗', '能给我看一个例子吗'],
  ['How would I measure that', 'How would I measure that'],
  ['**Which metric should I check first?**', 'Which metric should I check first?'],
])('accepts a single natural question with optional wrapping or omitted punctuation', async (output, text) => {
  vi.mocked(complete).mockResolvedValue(reply(output));
  expect((await generateFollowUpSuggestion({ ...options, messages }))?.text).toBe(text);
});

it('accepts a finished question at the token limit and drops a truncated one', async () => {
  vi.mocked(complete).mockResolvedValueOnce({ ...reply('How can I compare them?'), stopReason: 'length' })
    .mockResolvedValueOnce({ ...reply('How can I compare'), stopReason: 'length' });
  expect((await generateFollowUpSuggestion({ ...options, messages }))?.text).toBe('How can I compare them?');
  expect(await generateFollowUpSuggestion({ ...options, messages })).toBeNull();
});

it('respects a smaller configured model output limit', async () => {
  await generateFollowUpSuggestion({ ...options, messages, model: { ...model, maxTokens: 384 } });
  expect(vi.mocked(complete).mock.calls[0][2]?.maxTokens).toBe(384);
});


it('keeps visible XML in an assistant answer usable as question context', async () => {
  const result = await generateFollowUpSuggestion({ ...options, messages: [user('Explain XML'), reply('Use <context>example</context> as a sample element.')] });
  expect(result?.text).toBe('How can I set the TTL?');
  expect(prompt()).toContain('<context>example</context>');
});

it('does not read an unrelated note that shares only a Chinese question word', async () => {
  vi.mocked(scanMemoryIndex).mockResolvedValue([{ name: '\u5982\u4f55\u79cd\u690d\u5170\u82b1', description: 'Orchid care', filePath: 'orchids.md', mtimeMs: 0 }]);
  await generateFollowUpSuggestion({ ...options, memoryEnabled: true, messages: [user('\u5982\u4f55 configure Redis?'), reply('Set a TTL.')] });
  expect(vfs.readFile).not.toHaveBeenCalled();
});


it('requires corroboration before disclosing a note matched by one incidental word', async () => {
  vi.mocked(scanMemoryIndex).mockResolvedValue([{ name: 'Orchids need water', description: 'Gardening notes', filePath: 'orchids.md', mtimeMs: 0 }]);
  await generateFollowUpSuggestion({ ...options, memoryEnabled: true, messages: [user('Does Redis need a TTL?'), reply('Set an expiry.')] });
  expect(vfs.readFile).not.toHaveBeenCalled();
});
