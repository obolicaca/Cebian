import { expect, it } from 'vitest';
import { composeInstruction, composerSnapshot } from './composer-content';
import { attachmentToken } from '@/lib/agent/attachment-tokens';
import { tabReferenceToken } from '@/lib/agent/tab-references';
import { historyQuoteToken } from '@/lib/agent/quote-tokens';
import type { Attachment } from '@/lib/agent/attachments';

it('保存后重开时恢复附件位置、提示词正文、技能路径和网页及历史引用', () => {
  const tab = tabReferenceToken({ id: crypto.randomUUID(), tabId: 3, title: 'Docs', url: 'https://example.org/' });
  const history = historyQuoteToken('Earlier conversation', 'user message', crypto.randomUUID());
  const file: Attachment = { type: 'file', name: 'notes.txt', content: 'contents', size: 8, mimeType: 'text/plain' };
  const folder: Attachment = { type: 'folder', name: 'project', fileCount: 1, files: [{ path: 'src/main.bin', data: 'AP8=' }] };
  const ids = new WeakMap<Attachment, string>([[file, crypto.randomUUID()]]);
  const text = [tab, attachmentToken(ids.get(file)!), '/extract', '/recap', history].join(' ');
  const skill = { name: 'extract', filePath: '~/.cebian/skills/extract/SKILL.md' };
  const prompt = { name: 'recap', body: 'Saved prompt body' };
  const { text: instruction, references, skillsToSend, promptsToSend } = composeInstruction(text, [skill], ['recap'], [prompt]);
  const snapshot = composerSnapshot(text, references, [file, folder], ids)!;
  expect(instruction).toBe(tab + ' ' + history);
  expect(skillsToSend).toEqual([skill]);
  expect(promptsToSend).toEqual([prompt]);
  expect(snapshot.text).toBe(text + ' ' + attachmentToken(ids.get(folder)!));
  const saved = JSON.parse(JSON.stringify({ attachments: [file, folder], composerDisplay: snapshot }));
  expect(saved.attachments[1].files).toEqual(folder.files);
  const restored = new WeakMap<Attachment, string>();
  saved.attachments.forEach((a: Attachment, i: number) => restored.set(a, saved.composerDisplay.attachments[i].id));
  expect(composerSnapshot(snapshot.text, references, saved.attachments, restored)).toEqual(snapshot);
});

it('重开后保留已保存的同名 Prompt，即使安装索引已经变化', () => {
  const prompt = { name: 'summary', body: 'saved instructions' };
  const skill = { name: 'summary', filePath: '~/.cebian/skills/summary/SKILL.md' };
  const content = composeInstruction('/summary keep these words', [skill], [], [prompt]);
  expect(content.text).toBe('keep these words');
  expect(content.promptsToSend).toEqual([prompt]);
  expect(content.skillsToSend).toEqual([]);
});
