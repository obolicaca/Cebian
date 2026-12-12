import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { attachmentToken, describeCopiedChatText } from '@/lib/agent/attachment-tokens';
import { buildTextPrefix } from '@/lib/agent/attachments';
import { stripComposerDisplay, wrapComposerDisplay } from '@/lib/agent/composer-display';
import { extractFolderAttachments, replaceUserText } from '@/lib/agent/message-helpers';
import { historyQuoteToken } from '@/lib/agent/quote-tokens';
import { tabReferenceToken } from '@/lib/agent/tab-references';
import type { CopiedChatReferences } from '@/lib/ui/clipboard';
import { UserMessageBubble } from './Message';
import { composeUserMessage } from '@/entrypoints/background/agent/prompt-composer';

const { captureCopy } = vi.hoisted(() => ({ captureCopy: vi.fn() }));
vi.mock('@/components/common/CopyButton', () => ({
  CopyButton: (props: unknown) => { captureCopy(props); return null; },
}));
vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));

it('retains every reference in a copied message containing a screenshot and a workspace file', () => {
  const sessionId = crypto.randomUUID();
  const workspacePath = 'uploads/' + crypto.randomUUID();
  const imageId = crypto.randomUUID();
  const folderId = crypto.randomUUID();
  const tab = tabReferenceToken({ id: 'tab', tabId: 1, title: 'Dashboard', url: 'https://example.com' });
  const quote = historyQuoteToken('Previous chat', 'A prior exchange');
  const text = [tab, attachmentToken(imageId), attachmentToken(folderId), quote].join(' ');
  const display = wrapComposerDisplay({ text, references: [], attachments: [
    { id: imageId, type: 'image', name: 'Screenshot' },
    { id: folderId, type: 'folder', name: 'report.xlsx' },
  ] });
  const prefix = buildTextPrefix([{ type: 'folder', name: 'report.xlsx', fileCount: 1, workspacePath,
    office: { textPath: 'parsed.md', preview: '# Sheet One' } }]);
  const markup = renderToStaticMarkup(createElement(UserMessageBubble, { sessionId, msg: {
    role: 'user', timestamp: 0, content: [
      { type: 'text', text: display + prefix + '\n\n<user-request>' + text + '</user-request>' },
      { type: 'image', data: 'YWJj', mimeType: 'image/png' },
    ],
  } }));

  expect(markup).toContain('data-attachment-pill="folder"');
  const [{ text: plain, references }] = captureCopy.mock.calls.at(-1) as [{ text: string; references: CopiedChatReferences }];
  expect(plain).toBe('@Dashboard Screenshot report.xlsx “Previous chat”');
  expect(references.quotedText).toBe(text);
  expect(references.attachments?.[folderId]).toEqual({
    type: 'folder', name: 'report.xlsx', path: `/workspaces/${sessionId}/${workspacePath}`,
    officeTextPath: 'parsed.md',
  });
  expect(describeCopiedChatText(references.quotedText!, new Map(Object.entries(references.attachments!)))).toBe(plain);
});

it('keeps the full Office cache index for copying even when the model manifest is shortened', async () => {
  const workspacePath = 'uploads/' + crypto.randomUUID();
  const officeEntries = Array.from({ length: 100 }, (_, index) => ({
    path: 'folder/' + 'a'.repeat(100) + index + '.xlsx',
    textPath: `office-extract-${index + 1}.md`,
  }));
  const display = { text: 'Read these documents', references: [] };
  const request = await composeUserMessage(display.text, [{
    type: 'folder', name: 'docs', workspacePath, fileCount: officeEntries.length, officeEntries,
  }], false, [], [], [], display, false);
  const message = { role: 'user' as const, content: request, timestamp: 0 };
  expect(stripComposerDisplay(request)).not.toContain(officeEntries.at(-1)!.textPath);
  expect(extractFolderAttachments(message)[0].officeEntries).toEqual(officeEntries);
  const edited = replaceUserText(message, 'Review them', { ...display, text: 'Review them' });
  expect(extractFolderAttachments(edited)[0].officeEntries).toEqual(officeEntries);
});
