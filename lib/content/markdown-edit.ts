/**
 * Markdown 预览页内编辑的块级规划与渲染（纯逻辑，无 DOM）。
 *
 * 页内编辑按顶层块进行：可编辑块渲染成 HTML 供 contenteditable 修改，保存时
 * 经 turndown 回转；含数学公式 / 内嵌原始 HTML 的块回转无法保真，标记为不可
 * 页内编辑（UI 引导到源码视图）。块切分复用流式渲染的 splitMarkdownBlocks，
 * 保证 blocks.join('') === 原文。
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import TurndownService from 'turndown';
import { highlightedCodeBlock, strikethrough, taskListItems, tables } from 'turndown-plugin-gfm';
import { splitMarkdownBlocks } from './markdown-blocks';

type MarkdownEditBlockReason = 'math' | 'raw-html';

interface MarkdownEditBlock {
  /** 块源码（含尾随空行），拼接等于原文。 */
  source: string;
  editable: boolean;
  reason?: MarkdownEditBlockReason;
}

interface MarkdownEditPlan {
  blocks: MarkdownEditBlock[];
}

const parser = unified().use(remarkParse).use(remarkGfm);

/** 块内是否含数学定界符（$...$ / $$...$$）。VFS 预览不开 normalizeMath，
 *  但 remark-math 语义的公式在渲染器里按需启用，回转无法表达，一律保守标记。 */
function hasMath(source: string): boolean {
  return /\$\$[\s\S]+?\$\$|\$(?!\s)[^$\n]+(?<!\s)\$/u.test(source);
}

/** 块内是否含内嵌原始 HTML（react-markdown 无 rehype-raw，渲染即丢弃）。 */
function hasRawHtml(source: string): boolean {
  const tree = parser.parse(source);
  let found = false;
  const walk = (node: { type: string; children?: unknown[] }) => {
    if (found) return;
    if (node.type === 'html') { found = true; return; }
    for (const child of node.children ?? []) walk(child as { type: string; children?: unknown[] });
  };
  walk(tree as { type: string; children?: unknown[] });
  return found;
}

function planMarkdownEdit(source: string): MarkdownEditPlan {
  const rawBlocks = splitMarkdownBlocks(source);
  // 空正文提供一个空可编辑块，既保持 blocks.join('') === source，也让空文档可在预览态直接输入。
  if (rawBlocks.length === 0) {
    return { blocks: [{ source: '', editable: true }] };
  }
  const blocks = rawBlocks.map(blockSource => {
    if (hasMath(blockSource)) return { source: blockSource, editable: false, reason: 'math' as const };
    if (hasRawHtml(blockSource)) return { source: blockSource, editable: false, reason: 'raw-html' as const };
    return { source: blockSource, editable: true };
  });
  return { blocks };
}

/**
 * 分离 frontmatter 原文前缀与正文。前缀按**分隔符**判定而非解析结果：
 * 空 frontmatter（`---\n---`）或非对象 YAML 的 data 为空/非对象，但分隔符仍在，
 * 若并入 body 会被回转破坏。前缀含结尾分隔符后的换行，`frontmatter + body === content`。
 */
function splitMarkdownFrontmatter(content: string): { frontmatter: string; body: string } {
  const match = content.match(/^---\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/);
  if (!match) return { frontmatter: '', body: content };
  return { frontmatter: match[0], body: content.slice(match[0].length) };
}

/**
 * 拼接 frontmatter 前缀与正文：若 frontmatter 结尾无换行（如仅含 `---\n---` 的文件）
 * 且正文非空，自动补一个与 frontmatter 行尾风格一致的换行，避免破坏闭合分隔符。
 */
function joinMarkdownFrontmatter(frontmatter: string, body: string): string {
  if (!frontmatter || !body || frontmatter.endsWith('\n')) return frontmatter + body;
  const eol = frontmatter.includes('\r\n') ? '\r\n' : '\n';
  return frontmatter + eol + body;
}

// ─── 块级 Markdown → HTML（供 contenteditable 渲染；与回转规则互逆） ───

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function escapeAttr(text: string): string {
  return escapeHtml(text);
}

interface MdNode {
  type: string;
  children?: MdNode[];
  value?: string;
  depth?: number;
  ordered?: boolean;
  start?: number;
  checked?: boolean | null;
  url?: string;
  title?: string | null;
  alt?: string;
  lang?: string | null;
  align?: (string | null)[];
}

/** 容器节点渲染时把行内渲染函数传下去（图片解析等钩子对嵌套内容同样生效）。 */
type InlineRenderer = (nodes: MdNode[] | undefined) => string;

function renderInline(nodes: MdNode[] | undefined): string {
  return (nodes ?? []).map(node => renderNode(node, renderInline)).join('');
}

function renderNode(node: MdNode, inline: InlineRenderer): string {
  switch (node.type) {
    case 'text': return escapeHtml(node.value ?? '');
    case 'strong': return `<strong>${inline(node.children)}</strong>`;
    case 'emphasis': return `<em>${inline(node.children)}</em>`;
    case 'delete': return `<del>${inline(node.children)}</del>`;
    case 'inlineCode': return `<code>${escapeHtml(node.value ?? '')}</code>`;
    case 'break': return '<br>';
    case 'link': return `<a href="${escapeAttr(node.url ?? '')}">${inline(node.children)}</a>`;
    case 'image': return `<img src="${escapeAttr(node.url ?? '')}" alt="${escapeAttr(node.alt ?? '')}">`;
    case 'paragraph': return `<p>${inline(node.children)}</p>`;
    case 'heading': return `<h${node.depth}>${inline(node.children)}</h${node.depth}>`;
    case 'code': return `<pre><code${node.lang ? ` class="language-${escapeAttr(node.lang)}"` : ''}>${escapeHtml(node.value ?? '')}\n</code></pre>`;
    case 'blockquote': return `<blockquote>${(node.children ?? []).map(child => renderNode(child, inline)).join('')}</blockquote>`;
    case 'list': {
      const tag = node.ordered ? 'ol' : 'ul';
      const start = node.ordered && node.start != null && node.start !== 1 ? ` start="${node.start}"` : '';
      return `<${tag}${start}>${(node.children ?? []).map(child => renderNode(child, inline)).join('')}</${tag}>`;
    }
    case 'listItem': {
      const content = (node.children ?? []).map(child => renderNode(child, inline)).join('');
      if (node.checked != null) {
        return `<li><input type="checkbox"${node.checked ? ' checked' : ''}> ${content.replace(/^<p>|<\/p>$/g, '')}</li>`;
      }
      return `<li>${content}</li>`;
    }
    case 'table': {
      const [head, ...body] = node.children ?? [];
      const align = node.align ?? [];
      const renderRow = (row: MdNode, cellTag: 'th' | 'td') =>
        `<tr>${(row.children ?? []).map((cell, index) => {
          const style = align[index] ? ` style="text-align:${align[index]}"` : '';
          return `<${cellTag}${style}>${inline(cell.children)}</${cellTag}>`;
        }).join('')}</tr>`;
      return `<table><thead>${head ? renderRow(head, 'th') : ''}</thead><tbody>${body.map(row => renderRow(row, 'td')).join('')}</tbody></table>`;
    }
    case 'thematicBreak': return '<hr>';
    case 'html': return '';
    default: return inline(node.children);
  }
}

/** 单块 Markdown → HTML。只覆盖可编辑块会出现的构造；数学/原始 HTML 块已被规划器排除。
 *  `resolveImageUrl` 把 VFS 相对路径映射成可加载的 blob URL（仅显示用）；回转经
 *  `data-cebian-src` 还原原始路径，源文件不被 blob URL 污染。 */
function markdownBlockHtml(source: string, resolveImageUrl?: (url: string) => string | undefined): string {
  if (!source.trim()) return '<p><br></p>';
  const tree = parser.parse(source) as unknown as MdNode;
  const render: InlineRenderer = nodes => (nodes ?? []).map(node => {
    if (node.type === 'image' && resolveImageUrl) {
      const resolved = resolveImageUrl(node.url ?? '');
      if (resolved) {
        return `<img src="${escapeAttr(resolved)}" data-cebian-src="${escapeAttr(node.url ?? '')}" alt="${escapeAttr(node.alt ?? '')}">`;
      }
    }
    return renderNode(node, render);
  }).join('');
  return (tree.children ?? []).map(node => renderNode(node, render)).join('\n');
}

/** 编辑后的块 HTML → Markdown。与 markdownBlockHtml 互逆；配置与选区转 Markdown 一致。 */
function htmlBlockToMarkdown(html: string): string {
  const converter = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-', emDelimiter: '*' });
  converter.use([highlightedCodeBlock, strikethrough, tables, taskListItems]);
  // 图片显示用 blob URL（data-cebian-src 记录原始 VFS 路径）：回转还原原始路径，
  // 源文件不被 blob: / 绝对 URL 污染。
  converter.addRule('vfsImage', {
    filter: node => node.nodeName === 'IMG' && node.getAttribute('data-cebian-src') !== null,
    replacement: (_content, node) => {
      const element = node as HTMLElement;
      const src = element.getAttribute('data-cebian-src') ?? '';
      const alt = element.getAttribute('alt') ?? '';
      return `![${alt}](${src})`;
    },
  });
  // 移除行内实时编辑用于脱离格式标签的零宽空格，避免污染源文件；
  // 任务列表插件输出 `-   [x]  text`（多空格），归一为单空格，与源格式一致。
  return converter.turndown(html)
    .replace(/\u200B/g, '')
    .replace(/^(\s*-\s+)\[([ xX])\]\s+/gm, '- [$2] ')
    .trim();
}

export { planMarkdownEdit, splitMarkdownFrontmatter, joinMarkdownFrontmatter, markdownBlockHtml, htmlBlockToMarkdown };
export type { MarkdownEditBlock, MarkdownEditPlan, MarkdownEditBlockReason };
