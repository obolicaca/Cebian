import { describe, it, expect } from 'vitest';
import { matchBlockPrefix, matchTaskListPrefix, matchInlineEnding } from '@/lib/content/markdown-live-rules';

describe('matchBlockPrefix', () => {
  it('匹配 1-6 级标题，保留后缀文本并兼容 NBSP', () => {
    expect(matchBlockPrefix('# ')).toEqual({ kind: 'heading', depth: 1, rest: '' });
    expect(matchBlockPrefix('## nihao')).toEqual({ kind: 'heading', depth: 2, rest: 'nihao' });
    expect(matchBlockPrefix('######\u00A0六级标题')).toEqual({ kind: 'heading', depth: 6, rest: '六级标题' });
    expect(matchBlockPrefix('####### too many')).toBeNull();
    expect(matchBlockPrefix('##nihao')).toBeNull();
  });

  it('匹配无序列表、有序列表与任务列表（任务列表优先）', () => {
    expect(matchBlockPrefix('- ')).toEqual({ kind: 'bullet-list', rest: '' });
    expect(matchBlockPrefix('* item')).toEqual({ kind: 'bullet-list', rest: 'item' });
    expect(matchBlockPrefix('+ item')).toEqual({ kind: 'bullet-list', rest: 'item' });
    expect(matchBlockPrefix('1. step')).toEqual({ kind: 'ordered-list', start: 1, rest: 'step' });
    expect(matchBlockPrefix('3. third')).toEqual({ kind: 'ordered-list', start: 3, rest: 'third' });
    expect(matchBlockPrefix('- [ ] todo')).toEqual({ kind: 'task-list', checked: false, rest: 'todo' });
    expect(matchBlockPrefix('- [x] done')).toEqual({ kind: 'task-list', checked: true, rest: 'done' });
    expect(matchBlockPrefix('* [X] DONE')).toEqual({ kind: 'task-list', checked: true, rest: 'DONE' });
  });

  it('匹配引用块、分割线与围栏代码块', () => {
    expect(matchBlockPrefix('> quote')).toEqual({ kind: 'blockquote', rest: 'quote' });
    expect(matchBlockPrefix('--- ')).toEqual({ kind: 'thematic-break' });
    expect(matchBlockPrefix('---', 'enter')).toEqual({ kind: 'thematic-break' });
    expect(matchBlockPrefix('---', 'input')).toBeNull();
    expect(matchBlockPrefix('```ts ')).toEqual({ kind: 'code-block', lang: 'ts' });
    expect(matchBlockPrefix('```', 'enter')).toEqual({ kind: 'code-block', lang: '' });
    expect(matchBlockPrefix('```python', 'enter')).toEqual({ kind: 'code-block', lang: 'python' });
    expect(matchBlockPrefix('```ts', 'input')).toBeNull();
  });

  it('剥离零宽空格后仍正常匹配', () => {
    expect(matchBlockPrefix('\u200B## 标题')).toEqual({ kind: 'heading', depth: 2, rest: '标题' });
  });
});

describe('matchTaskListPrefix', () => {
  it('在已有列表项内匹配 [ ] 与 [x] 前缀并兼容 NBSP', () => {
    expect(matchTaskListPrefix('[ ] ')).toEqual({ checked: false, rest: '' });
    expect(matchTaskListPrefix('[x] done')).toEqual({ checked: true, rest: 'done' });
    expect(matchTaskListPrefix('[X]\u00A0DONE')).toEqual({ checked: true, rest: 'DONE' });
    expect(matchTaskListPrefix('[ ]todo')).toBeNull();
    expect(matchTaskListPrefix('plain')).toBeNull();
  });
});

describe('matchInlineEnding', () => {
  it('匹配粗体、斜体、删除线与行内代码', () => {
    expect(matchInlineEnding('hello **world**')).toEqual({ kind: 'strong', start: 6, end: 15, text: 'world' });
    expect(matchInlineEnding('__加粗__')).toEqual({ kind: 'strong', start: 0, end: 6, text: '加粗' });
    expect(matchInlineEnding('a *b*')).toEqual({ kind: 'emphasis', start: 2, end: 5, text: 'b' });
    expect(matchInlineEnding('a _italic_')).toEqual({ kind: 'emphasis', start: 2, end: 10, text: 'italic' });
    expect(matchInlineEnding('~~old~~')).toEqual({ kind: 'delete', start: 0, end: 7, text: 'old' });
    expect(matchInlineEnding('run `pnpm test`')).toEqual({ kind: 'inline-code', start: 4, end: 15, text: 'pnpm test' });
  });

  it('匹配链接与图片（图片优先于链接）', () => {
    expect(matchInlineEnding('see [docs](https://example.com)')).toEqual({
      kind: 'link',
      start: 4,
      end: 31,
      text: 'docs',
      url: 'https://example.com',
    });
    expect(matchInlineEnding('pic ![cat](assets/cat.png)')).toEqual({
      kind: 'image',
      start: 4,
      end: 26,
      alt: 'cat',
      url: 'assets/cat.png',
    });
  });

  it('不完整语法与易冲突序列不误触发', () => {
    // 正在输入 **bold** 途中的 **bold* 不能误判为斜体
    expect(matchInlineEnding('**bold*')).toBeNull();
    // 标识符内的下划线不误判为斜体
    expect(matchInlineEnding('foo_bar_baz')).toBeNull();
    // 正在输入围栏 ``` 不误判为行内代码
    expect(matchInlineEnding('``a`')).toBeNull();
    // 空内容或空白包裹不触发
    expect(matchInlineEnding('** **')).toBeNull();
    expect(matchInlineEnding('`   `')).toBeNull();
    expect(matchInlineEnding('')).toBeNull();
  });
});
