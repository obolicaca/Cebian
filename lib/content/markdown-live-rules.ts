/**
 * Markdown 预览页内编辑的实时输入规则（纯逻辑，无 DOM）。
 *
 * 将用户在 contentEditable 块中输入的行首块级前缀（标题、列表、任务项、引用、
 * 分割线、代码块）与刚闭合的行内定界符（粗体、斜体、删除线、行内代码、链接、图片）
 * 解析为结构化转换指令，由视图层应用到 DOM 并精准恢复光标。
 */

type BlockRuleTrigger = 'input' | 'enter';

type BlockRuleMatch =
  | { kind: 'heading'; depth: 1 | 2 | 3 | 4 | 5 | 6; rest: string }
  | { kind: 'bullet-list'; rest: string }
  | { kind: 'ordered-list'; start: number; rest: string }
  | { kind: 'task-list'; checked: boolean; rest: string }
  | { kind: 'blockquote'; rest: string }
  | { kind: 'thematic-break' }
  | { kind: 'code-block'; lang: string };

type InlineRuleMatch =
  | { kind: 'strong'; start: number; end: number; text: string }
  | { kind: 'emphasis'; start: number; end: number; text: string }
  | { kind: 'delete'; start: number; end: number; text: string }
  | { kind: 'inline-code'; start: number; end: number; text: string }
  | { kind: 'link'; start: number; end: number; text: string; url: string }
  | { kind: 'image'; start: number; end: number; alt: string; url: string };

/**
 * 匹配当前段落/行的块级 Markdown 前缀。
 * - `input`：普通输入/IME 上屏后触发（要求语法后带空格，避免用户尚未输完前缀时误转换）。
 * - `enter`：回车前触发（用于分割线 `---`、围栏代码块 ```` ```lang ````）。
 */
function matchBlockPrefix(lineText: string, trigger: BlockRuleTrigger = 'input'): BlockRuleMatch | null {
  // contentEditable 中的空格常为 NBSP (\u00A0)，同时剥离光标占位零宽空格。
  const normalized = lineText.replace(/\u200B/g, '').replace(/\u00A0/g, ' ');

  if (trigger === 'enter') {
    if (/^(?:---+|___+|\*\*\*+)[ \t]*$/.test(normalized)) {
      return { kind: 'thematic-break' };
    }
    const fence = normalized.match(/^```([a-zA-Z0-9_+-]*)[ \t]*$/);
    if (fence) {
      return { kind: 'code-block', lang: fence[1] };
    }
    return null;
  }

  // 任务列表优先于普通无序列表判定。
  const task = normalized.match(/^[-*+] \[([ xX])\] (.*)$/);
  if (task) {
    return { kind: 'task-list', checked: task[1].toLowerCase() === 'x', rest: task[2] };
  }

  const heading = normalized.match(/^(#{1,6}) (.*)$/);
  if (heading) {
    return { kind: 'heading', depth: heading[1].length as 1 | 2 | 3 | 4 | 5 | 6, rest: heading[2] };
  }

  const bullet = normalized.match(/^[-*+] (.*)$/);
  if (bullet) {
    return { kind: 'bullet-list', rest: bullet[1] };
  }

  const ordered = normalized.match(/^(\d+)\. (.*)$/);
  if (ordered) {
    return { kind: 'ordered-list', start: Number(ordered[1]), rest: ordered[2] };
  }

  const quote = normalized.match(/^> (.*)$/);
  if (quote) {
    return { kind: 'blockquote', rest: quote[1] };
  }

  if (/^(?:---+|___+|\*\*\*+) $/.test(normalized)) {
    return { kind: 'thematic-break' };
  }

  const fence = normalized.match(/^```([a-zA-Z0-9_+-]*) $/);
  if (fence) {
    return { kind: 'code-block', lang: fence[1] };
  }

  return null;
}

/**
 * 匹配无序列表项内的任务列表前缀（`[ ] ` / `[x] `）。
 * 逐字键入 `- [ ] ` 时，输入 `- ` 已将当前行转为 `<li>`，后续键入 `[ ] ` 由此规则升级为任务项。
 */
function matchTaskListPrefix(itemText: string): { checked: boolean; rest: string } | null {
  const normalized = itemText.replace(/\u200B/g, '').replace(/\u00A0/g, ' ');
  const task = normalized.match(/^\[([ xX])\] (.*)$/);
  if (!task) return null;
  return { checked: task[1].toLowerCase() === 'x', rest: task[2] };
}

/**
 * 匹配紧邻光标前刚刚闭合的行内 Markdown 语法。
 * 返回的 `start` / `end` 为 `textBeforeCaret` 的精确字符偏移（保留原长，不做长度变化归一化）。
 */
function matchInlineEnding(textBeforeCaret: string): InlineRuleMatch | null {
  if (!textBeforeCaret) return null;
  // 仅将 NBSP 1:1 替换为普通空格，保持偏移量与原文本节点严格一致。
  const text = textBeforeCaret.replace(/\u00A0/g, ' ');
  const end = text.length;

  const image = text.match(/!\[([^\]]*)\]\(([^)\s]+)\)$/);
  if (image && image.index !== undefined) {
    return { kind: 'image', start: image.index, end, alt: image[1], url: image[2] };
  }

  const link = text.match(/(?<!!)\[([^\]]+)\]\(([^)\s]+)\)$/);
  if (link && link.index !== undefined) {
    return { kind: 'link', start: link.index, end, text: link[1], url: link[2] };
  }

  // 反引号前不能紧贴反引号，避免输入 ``` 代码块围栏时误触发行内代码。
  const code = text.match(/(?<!`)`([^`\n]+)`$/);
  if (code && code.index !== undefined && code[1].trim().length > 0) {
    return { kind: 'inline-code', start: code.index, end, text: code[1] };
  }

  const strongStar = text.match(/\*\*([^\s*](?:[^*]*[^\s*])?)\*\*$/);
  if (strongStar && strongStar.index !== undefined) {
    return { kind: 'strong', start: strongStar.index, end, text: strongStar[1] };
  }

  const strongUnder = text.match(/(?<![\w_])__([^\s_](?:[^_]*[^\s_])?)__$/);
  if (strongUnder && strongUnder.index !== undefined) {
    return { kind: 'strong', start: strongUnder.index, end, text: strongUnder[1] };
  }

  const del = text.match(/~~([^\s~](?:[^~]*[^\s~])?)~~$/);
  if (del && del.index !== undefined) {
    return { kind: 'delete', start: del.index, end, text: del[1] };
  }

  // 单星号/单下划线前不能紧贴同类符号，避免在输入 **bold** 途中的 **bold* 提前误判为斜体。
  const emStar = text.match(/(?<!\*)\*([^\s*](?:[^*]*[^\s*])?)\*$/);
  if (emStar && emStar.index !== undefined) {
    return { kind: 'emphasis', start: emStar.index, end, text: emStar[1] };
  }

  const emUnder = text.match(/(?<![\w_])_([^\s_](?:[^_]*[^\s_])?)_$/);
  if (emUnder && emUnder.index !== undefined) {
    return { kind: 'emphasis', start: emUnder.index, end, text: emUnder[1] };
  }

  return null;
}

export { matchBlockPrefix, matchTaskListPrefix, matchInlineEnding };
export type { BlockRuleTrigger, BlockRuleMatch, InlineRuleMatch };
