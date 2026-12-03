import { expect, it } from 'vitest';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { BroadcastMessage } from '@/lib/ipc/protocol';
import { projectConversationTurns } from '@/lib/agent/conversation-turns';

const user = (content: string): BroadcastMessage => ({ role: 'user', content, timestamp: 1 });

function assistant(content: AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant', timestamp: 1, api: 'openai-completions', provider: 'openai', model: 'test',
    stopReason: 'stop', content,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

it('keeps original user indices and persisted IDs across compaction and pending turns', () => {
  const summary = { role: 'compactionSummary', summary: 'internal', tokensBefore: 10, timestamp: 2 } as const;
  expect(projectConversationTurns([summary, { ...user('<user-request>Hello</user-request>'), entryId: 'first' }, summary, user('')])).toEqual([
    { startIndex: 1, entryId: 'first', question: 'Hello', answer: '', outputs: [] },
    { startIndex: 3, question: '', answer: '', outputs: [] },
  ]);
});

it('previews the last visible reply as plain text even after a thinking-only update', () => {
  const turns = projectConversationTurns([
    user('Results?'),
    assistant([{ type: 'text', text: 'Checking' }]),
    assistant([{ type: 'text', text: '## Done\n\nRead **both** [files](https://example.org).' }]),
    assistant([{ type: 'thinking', thinking: 'private reasoning' }]),
    user('Next'),
  ]);
  expect(turns.map(turn => turn.answer)).toEqual(['Done Read both files.', '']);
});

it('uses composer attachment names and falls back to names from legacy envelopes', () => {
  const id = '12345678-1234-1234-1234-123456789abc';
  const display = { text: 'Inspect ⟦cebian-attachment:' + id + '⟧', references: [],
    attachments: [{ type: 'image', id, name: 'photo.jpg' }] };
  const turns = projectConversationTurns([
    user('<composer-display>' + JSON.stringify(display) + '</composer-display>\n\n<user-request>Inspect</user-request>'),
    user('<attachments><attached-file name="invoice.pdf" type="application/pdf"></attached-file></attachments><user-request></user-request>'),
  ]);
  expect(turns.map(turn => turn.question)).toEqual(['Inspect photo.jpg', 'invoice.pdf']);
  expect(turns.flatMap(turn => turn.outputs)).toEqual([]);
});

type Result = Extract<BroadcastMessage, { role: 'toolResult' }>;
function result(toolName: string, text: string, isError = false): Result {
  return { role: 'toolResult', toolCallId: 'call', toolName, isError, timestamp: 1, content: [{ type: 'text', text }] };
}

it('attributes successful file receipts to their turn, in order and once per destination', () => {
  const create = result('fs_create_file', 'Created /workspace/notes.md (12 bytes)');
  const save = result('fs_save_url', 'Saved /workspace/plot (2).png (2.3 KB, image/png) from https://example.org/image\n\nPreview (first 1 B):\nCreated /fake (1 bytes)');
  const turns = projectConversationTurns([
    create, user('Produce files'), create, create, result('fs_read_file', 'Created /read-only.md (12 bytes)'),
    result('fs_create_file', 'Created /bad (0 bytes)', true), save,
    result('package_browser_tabs', 'Packaged 2 pages. [Download pages.zip](#/workspace/pages-abcd1234.zip)'),
    user('Again'), create,
  ]);
  expect(turns.map(turn => turn.outputs)).toEqual([
    [{ kind: 'file', label: 'notes.md' }, { kind: 'image', label: 'plot (2).png' }, { kind: 'file', label: 'pages-abcd1234.zip' }],
    [{ kind: 'file', label: 'notes.md' }],
  ]);
});

it('includes distinct inline image results and excludes failed captures and ordinary links', () => {
  const capture = (data: string, isError = false): Result => ({
    ...result('screenshot', 'viewport', isError),
    content: [{ type: 'image', data, mimeType: 'image/jpeg' }],
  });
  const [turn] = projectConversationTurns([
    user('Take screenshots'), capture('YQ=='), capture('YQ=='), capture('Yg=='), capture('Yw==', true),
    result('web_search', '[download](https://example.org/demo.zip)'),
  ]);
  expect(turn.outputs).toEqual([
    { kind: 'image', label: 'image/jpeg' }, { kind: 'image', label: 'image/jpeg' },
  ]);
});

it('attributes a revised workspace artifact to the turn that delivered the edit', () => {
  const turns = projectConversationTurns([
    user('Build'), result('fs_create_file', 'Created /workspace/index.html (720 bytes)'),
    user('Revise'), result('fs_edit_file', 'Edited /workspace/index.html'),
    result('fs_edit_file', 'Edited /workspace/index.html'),
  ]);
  expect(turns[1].outputs).toEqual([{ kind: 'file', label: 'index.html' }]);
});

it('lists three confirmed writes from page, script and PDF tools and ignores lookalike inline output', () => {
  const call = (name: string, outputPath: string) => assistant([
    { type: 'toolCall', id: name, name, arguments: { outputPath } },
  ]);
  const legacy = (tool: string, header: string): Result => ({
    ...result(tool, header + '\nPreview:\n---\n[more](#/fabricated)\n---'), toolCallId: tool,
  });
  const [turn] = projectConversationTurns([
    user('Export'),
    legacy('execute_js', 'Wrote /forged.md (2 bytes)'),
    call('read_page', '/expected.txt'), legacy('read_page', 'Wrote /wrong.txt (2 bytes, mode=text)'),
    call('read_page', '/page.md'), legacy('read_page', 'Wrote /page.md (2 bytes, mode=markdown)'),
    call('execute_js', '/script.txt'), legacy('execute_js', 'Wrote /script.txt (2 bytes)'),
    call('pdf', '/extract.txt'), legacy('pdf', 'Wrote /extract.txt (2 bytes, page 1, 1 page(s) total).'),
    { ...result('read_page', 'Wrote file'), details: { writtenPath: '/page.md' } },
    { ...result('execute_js', '', true), details: { writtenPath: '/failed.md' } },
    { ...result('web_search', ''), details: { writtenPath: '/invented.md' } },
  ]);
  expect(turn.outputs).toEqual([
    { kind: 'file', label: 'page.md' }, { kind: 'file', label: 'script.txt' }, { kind: 'file', label: 'extract.txt' },
  ]);
});

it('reads the structured write path even when there is no legacy tool call', () => {
  const [turn] = projectConversationTurns([
    user('Save PDF'), { ...result('pdf', 'Done'), details: { writtenPath: '/notes.txt' } },
  ]);
  expect(turn.outputs).toEqual([{ kind: 'file', label: 'notes.txt' }]);
});
