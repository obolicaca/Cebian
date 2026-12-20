import { describe, it, expect } from 'vitest';
import { planMarkdownEdit, splitMarkdownFrontmatter, joinMarkdownFrontmatter, markdownBlockHtml, htmlBlockToMarkdown } from '@/lib/content/markdown-edit';

describe('planMarkdownEdit', () => {
  it('按顶层块切分，块源码拼接等于原文', () => {
    const source = '# A\n\ntext\n\n```\ncode\n```\n';
    const plan = planMarkdownEdit(source);
    expect(plan.blocks.map(block => block.source).join('')).toBe(source);
    expect(plan.blocks).toHaveLength(3);
  });

  it('普通块可编辑', () => {
    const plan = planMarkdownEdit('Some **bold** text.\n');
    expect(plan.blocks[0].editable).toBe(true);
  });

  it('数学公式块不可页内编辑（回转无法表达）', () => {
    const plan = planMarkdownEdit('Inline $x^2$ math.\n');
    expect(plan.blocks[0].editable).toBe(false);
    expect(plan.blocks[0].reason).toBe('math');
  });

  it('内嵌原始 HTML 块不可页内编辑（渲染即丢弃）', () => {
    const plan = planMarkdownEdit('Before <div class="raw">raw</div> after.\n');
    expect(plan.blocks[0].editable).toBe(false);
    expect(plan.blocks[0].reason).toBe('raw-html');
  });

  it('块级公式 $$ 同样不可编辑', () => {
    const plan = planMarkdownEdit('$$\nx^2\n$$\n');
    expect(plan.blocks[0].editable).toBe(false);
    expect(plan.blocks[0].reason).toBe('math');
  });

  it('空正文规划为单个空可编辑块，满足拼接不变量', () => {
    const plan = planMarkdownEdit('');
    expect(plan.blocks).toEqual([{ source: '', editable: true }]);
    expect(plan.blocks.map(block => block.source).join('')).toBe('');
  });
});

describe('markdownBlockHtml', () => {
  it('标题/行内格式渲染为 HTML', () => {
    expect(markdownBlockHtml('# Title\n')).toContain('<h1>Title</h1>');
    expect(markdownBlockHtml('Some **bold** text.\n')).toContain('<strong>bold</strong>');
  });

  it('GFM 表格与任务列表渲染', () => {
    expect(markdownBlockHtml('| a | b |\n| --- | --- |\n| 1 | 2 |\n')).toContain('<table>');
    const task = markdownBlockHtml('- [x] done\n- [ ] todo\n');
    expect(task).toContain('type="checkbox"');
    expect(task).toContain('checked');
  });

  it('代码块保留语言 class 与转义内容', () => {
    const html = markdownBlockHtml('```js\nconst x = 1 < 2;\n```\n');
    expect(html).toContain('language-js');
    expect(html).toContain('1 &lt; 2');
  });

  it('链接与图片保留 href/src', () => {
    expect(markdownBlockHtml('[t](https://e.x)\n')).toContain('href="https://e.x"');
    expect(markdownBlockHtml('![alt](img.png)\n')).toContain('src="img.png"');
  });

  it('图片解析钩子替换显示 src 并记录原始路径，回转还原原始路径', () => {
    const html = markdownBlockHtml('![cat](assets/cat.png)\n', url => url === 'assets/cat.png' ? 'blob:fake' : undefined);
    expect(html).toContain('src="blob:fake"');
    expect(html).toContain('data-cebian-src="assets/cat.png"');
    expect(htmlBlockToMarkdown(html)).toBe('![cat](assets/cat.png)');
  });

  it('嵌套结构里的图片同样走解析钩子', () => {
    const html = markdownBlockHtml('- item ![i](a.png)\n', () => 'blob:x');
    expect(html).toContain('data-cebian-src="a.png"');
    expect(htmlBlockToMarkdown(html)).toContain('![i](a.png)');
  });
});

describe('splitMarkdownFrontmatter', () => {
  it('常规 frontmatter 原样保留为前缀，拼接等于原文', () => {
    const content = '---\ntitle: T\n---\n\n# H\n';
    const { frontmatter, body } = splitMarkdownFrontmatter(content);
    expect(frontmatter + body).toBe(content);
    expect(body).toBe('\n# H\n');
  });

  it('空 frontmatter 的分隔符同样受保护（data 为空但前缀存在）', () => {
    const content = '---\n---\nbody\n';
    const { frontmatter, body } = splitMarkdownFrontmatter(content);
    expect(frontmatter).toBe('---\n---\n');
    expect(body).toBe('body\n');
  });

  it('非对象 YAML frontmatter 同样受保护', () => {
    const content = '---\njust a scalar\n---\nbody\n';
    const { frontmatter, body } = splitMarkdownFrontmatter(content);
    expect(frontmatter).toBe('---\njust a scalar\n---\n');
    expect(body).toBe('body\n');
  });

  it('无 frontmatter 时前缀为空；正文以 --- 开头但不是 frontmatter 的不误判', () => {
    expect(splitMarkdownFrontmatter('# H\n')).toEqual({ frontmatter: '', body: '# H\n' });
    const thematic = 'text\n\n---\n\nmore\n';
    expect(splitMarkdownFrontmatter(thematic)).toEqual({ frontmatter: '', body: thematic });
  });

  it('CRLF frontmatter 原样保留', () => {
    const content = '---\r\ntitle: T\r\n---\r\nbody\r\n';
    const { frontmatter, body } = splitMarkdownFrontmatter(content);
    expect(frontmatter + body).toBe(content);
    expect(body).toBe('body\r\n');
  });

  it('无尾随换行的仅 frontmatter 文件拼回非空正文时自动补换行保护分隔符', () => {
    const { frontmatter } = splitMarkdownFrontmatter('---\ntitle: T\n---');
    expect(joinMarkdownFrontmatter(frontmatter, 'hello')).toBe('---\ntitle: T\n---\nhello');
    expect(joinMarkdownFrontmatter('---\r\ntitle: T\r\n---', 'hello')).toBe('---\r\ntitle: T\r\n---\r\nhello');
    expect(joinMarkdownFrontmatter('---\ntitle: T\n---', '')).toBe('---\ntitle: T\n---');
    expect(joinMarkdownFrontmatter('---\ntitle: T\n---\n', 'hello')).toBe('---\ntitle: T\n---\nhello');
  });
});

describe('markdown block round-trip', () => {
  it('标题/段落/行内格式往返保真', () => {
    const source = '# Title\n\nSome **bold** and *italic* text.\n';
    expect(htmlBlockToMarkdown(markdownBlockHtml(source))).toBe('# Title\n\nSome **bold** and *italic* text.');
  });

  it('GFM 表格往返保真', () => {
    const source = '| a | b |\n| --- | --- |\n| 1 | 2 |\n';
    const output = htmlBlockToMarkdown(markdownBlockHtml(source));
    expect(output).toContain('| a | b |');
    expect(output).toContain('| 1 | 2 |');
  });

  it('任务列表往返保留勾选状态', () => {
    const source = '- [x] done\n- [ ] todo\n';
    const output = htmlBlockToMarkdown(markdownBlockHtml(source));
    expect(output).toContain('[x] done');
    expect(output).toContain('[ ] todo');
  });

  it('代码块往返保留语言与内容', () => {
    const source = '```js\nconst x = 1;\n```\n';
    const output = htmlBlockToMarkdown(markdownBlockHtml(source));
    expect(output).toContain('const x = 1;');
    expect(output).toContain('```js');
  });

  it('链接与图片往返保留地址', () => {
    const source = '[t](https://e.x) and ![alt](img.png)\n';
    const output = htmlBlockToMarkdown(markdownBlockHtml(source));
    expect(output).toContain('[t](https://e.x)');
    expect(output).toContain('![alt](img.png)');
  });

  it('编辑后的 HTML 回转只反映改动块', () => {
    const html = markdownBlockHtml('Some **bold** text.\n');
    const edited = html.replace('bold', 'strong-word');
    expect(htmlBlockToMarkdown(edited)).toBe('Some **strong-word** text.');
  });

  it('空块渲染为可点击占位段落，回转仍为空串不标脏', () => {
    const html = markdownBlockHtml('');
    expect(html).toBe('<p><br></p>');
    expect(htmlBlockToMarkdown(html)).toBe('');
  });

  it('单块内换行新增标题后回转保留两块结构，且不转义实时生成的标题', () => {
    expect(htmlBlockToMarkdown('<h3>原标题</h3><h2>nihao</h2>')).toBe('### 原标题\n\n## nihao');
  });

  it('回转时剥离行内编辑辅助用的零宽空格', () => {
    expect(htmlBlockToMarkdown('<p><strong>粗体</strong>\u200B后续文字</p>')).toBe('**粗体**后续文字');
  });
});
