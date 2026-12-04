import { expect, it } from 'vitest';
import { attachmentToken } from './attachment-tokens';
import type { ComposerDisplay } from './composer-display';
import { composerPreview } from './composer-preview';
import { historyQuoteToken, quoteToken } from './quote-tokens';
import { tabReferenceToken } from './tab-references';

const tab = tabReferenceToken({ id: 'page', tabId: 7, url: 'https://example.org/notes', title: '项目笔记' });

it('没有快照的任务也显示网页标题，不展示运行时附加的网页数据', () => {
  expect(composerPreview('总结 ' + tab)).toBe('总结 @项目笔记');
  expect(composerPreview(tab + '\n<tab-reference-data>hidden</tab-reference-data>')).toBe('@项目笔记');
  expect(composerPreview('保留 100% 和换行\n/摘录')).toBe('保留 100% 和换行\n/摘录');
});

it('按快照中的位置和 ID 显示素材名、历史标题和引用文字，保留原始输入', () => {
  const a = crypto.randomUUID(), b = crypto.randomUUID();
  const display: ComposerDisplay = {
    text: [attachmentToken(b), tab, attachmentToken(a), historyQuoteToken('昨日记录', '私有正文'), quoteToken('原句'), '/整理'].join('\n'),
    attachments: [{ id: a, type: 'folder', name: '项目' }, { id: b, type: 'file', name: '记录.md' }],
    references: [],
  };
  const saved = structuredClone(display);
  const instruction = '执行原文 ' + tab;
  expect(composerPreview(instruction, display)).toBe('记录.md\n@项目笔记\n项目\n“昨日记录”\n“原句”\n/整理');
  expect(display).toEqual(saved);
  expect(composerPreview('文字' + attachmentToken(a))).toBe('文字');
});
