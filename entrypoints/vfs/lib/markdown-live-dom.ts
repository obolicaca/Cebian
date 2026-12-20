/**
 * Markdown 预览页内编辑的 DOM 实时转换与键盘交互辅助。
 *
 * 消费 `lib/content/markdown-live-rules` 的纯匹配结果，对当前 `contentEditable` 块
 * 执行最小化 DOM 替换并精准恢复浏览器光标（兼容中文 IME 与 NBSP）。
 */
import { matchBlockPrefix, matchTaskListPrefix, matchInlineEnding, type BlockRuleTrigger } from '@/lib/content/markdown-live-rules';

type ResolveImageUrl = (url: string) => string | undefined;

const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const COMPLEX_CHILD_SELECTOR = 'ul, ol, table, pre, blockquote, hr';

/** 把折叠光标放到指定节点和偏移量。 */
function setCaret(node: Node, offset: number): void {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

/** 把光标放到容器内指定字符偏移处（按文本节点累加），空容器落到 (container, 0)。 */
function setCaretAtTextOffset(container: Node, targetOffset: number): void {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let remaining = Math.max(0, targetOffset);
  let lastText: Text | null = null;
  let current = walker.nextNode() as Text | null;
  while (current) {
    lastText = current;
    if (remaining <= current.data.length) {
      setCaret(current, remaining);
      return;
    }
    remaining -= current.data.length;
    current = walker.nextNode() as Text | null;
  }
  if (lastText) {
    setCaret(lastText, lastText.data.length);
  } else {
    setCaret(container, 0);
  }
}

/** 读取折叠选区在 container 内位于光标之前的文本。 */
function getTextBeforeCaret(container: Node, range: Range): string {
  const preRange = document.createRange();
  preRange.selectNodeContents(container);
  preRange.setEnd(range.startContainer, range.startOffset);
  return preRange.toString();
}

/** 计算当前折叠选区在 container 内的纯文本偏移量（剥离零宽空格，与规则匹配坐标系一致）。 */
function getCaretTextOffset(container: Node, range: Range): number {
  return getTextBeforeCaret(container, range).replace(/\u200B/g, '').length;
}

/** 判断折叠光标是否位于 container 的文本最末尾。 */
function isCaretAtEnd(container: Node, range: Range): boolean {
  const postRange = document.createRange();
  postRange.selectNodeContents(container);
  postRange.setStart(range.endContainer, range.endOffset);
  return postRange.toString().replace(/\u200B/g, '').length === 0;
}

/** 判断节点是否位于代码块或行内代码内（代码内不触发 Markdown 实时转换）。 */
function isInsideCode(node: Node, stopAt: HTMLElement): boolean {
  let current: Node | null = node;
  while (current && current !== stopAt) {
    if (current instanceof HTMLElement && (current.tagName === 'PRE' || current.tagName === 'CODE')) {
      return true;
    }
    current = current.parentNode;
  }
  return false;
}

/** 向上查找最近的满足条件的祖先元素（不超过 stopAt）。 */
function closestWithin(node: Node, stopAt: HTMLElement, predicate: (el: HTMLElement) => boolean): HTMLElement | null {
  let current: Node | null = node.nodeType === Node.ELEMENT_NODE ? node : node.parentNode;
  while (current && current !== stopAt) {
    if (current instanceof HTMLElement && predicate(current)) return current;
    current = current.parentNode;
  }
  return null;
}

/** 获取当前光标所在的可转换普通行容器（blockRoot 下的 <p>/<div> 或裸文本节点）。 */
function findPlainLineNode(blockRoot: HTMLElement, range: Range): { node: Node; text: string } | null {
  // 裸文本节点直接挂在 blockRoot 下（常见于删除所有子节点后直接键入）。
  if (range.startContainer.nodeType === Node.TEXT_NODE && range.startContainer.parentNode === blockRoot) {
    return { node: range.startContainer, text: (range.startContainer as Text).data };
  }
  const lineEl = closestWithin(range.startContainer, blockRoot, el =>
    (el.tagName === 'P' || el.tagName === 'DIV') && el.parentElement === blockRoot,
  );
  if (!lineEl) return null;
  if (lineEl.querySelector(COMPLEX_CHILD_SELECTOR)) return null;
  return { node: lineEl, text: lineEl.textContent ?? '' };
}

/** 创建带文本或占位 <br> 的容器内容。 */
function fillTextOrBreak(el: HTMLElement, text: string): void {
  if (text.length > 0) {
    el.textContent = text;
  } else {
    el.appendChild(document.createElement('br'));
  }
}

/** 尝试对当前行应用块级 Markdown 前缀转换，命中并替换 DOM 时返回 true。 */
function tryBlockTransform(blockRoot: HTMLElement, trigger: BlockRuleTrigger): boolean {
  const selection = window.getSelection();
  if (!selection || !selection.isCollapsed || selection.rangeCount === 0) return false;
  const range = selection.getRangeAt(0);
  if (!blockRoot.contains(range.startContainer)) return false;
  if (isInsideCode(range.startContainer, blockRoot)) return false;

  // 逐字输入 `- [ ] ` 时，输入 `- ` 已将当前行转为 <li>，这里把 <ul><li> 内的 `[ ] ` / `[x] ` 升级为任务项。
  if (trigger === 'input') {
    const listItem = closestWithin(range.startContainer, blockRoot, el => el.tagName === 'LI');
    if (
      listItem &&
      listItem.parentElement?.tagName === 'UL' &&
      !listItem.querySelector('input[type="checkbox"]') &&
      !listItem.querySelector(COMPLEX_CHILD_SELECTOR)
    ) {
      const itemText = listItem.textContent ?? '';
      const task = matchTaskListPrefix(itemText);
      if (task) {
        const caretOffset = getCaretTextOffset(listItem, range);
        const rawNormalizedLength = itemText.replace(/\u200B/g, '').length;
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        if (task.checked) {
          checkbox.checked = true;
          checkbox.setAttribute('checked', '');
        }
        const textNode = document.createTextNode(' ' + task.rest);
        listItem.replaceChildren(checkbox, textNode);
        const prefixLen = rawNormalizedLength - task.rest.length;
        setCaret(textNode, Math.min(textNode.data.length, 1 + Math.max(0, caretOffset - prefixLen)));
        return true;
      }
    }
  }

  const line = findPlainLineNode(blockRoot, range);
  if (!line) return false;

  const match = matchBlockPrefix(line.text, trigger);
  if (!match) return false;

  const caretOffset = line.node.nodeType === Node.TEXT_NODE
    ? (line.node as Text).data.slice(0, range.startOffset).replace(/\u200B/g, '').length
    : getCaretTextOffset(line.node, range);
  const rawNormalizedLength = line.text.replace(/\u200B/g, '').length;

  const replaceWith = (...nodes: Node[]) => {
    const parent = line.node.parentNode;
    if (!parent) return;
    for (const next of nodes) parent.insertBefore(next, line.node);
    parent.removeChild(line.node);
  };

  switch (match.kind) {
    case 'heading': {
      const heading = document.createElement(`h${match.depth}`);
      fillTextOrBreak(heading, match.rest);
      replaceWith(heading);
      const prefixLen = rawNormalizedLength - match.rest.length;
      setCaretAtTextOffset(heading, Math.max(0, caretOffset - prefixLen));
      return true;
    }
    case 'bullet-list': {
      const ul = document.createElement('ul');
      const li = document.createElement('li');
      fillTextOrBreak(li, match.rest);
      ul.appendChild(li);
      replaceWith(ul);
      const prefixLen = rawNormalizedLength - match.rest.length;
      setCaretAtTextOffset(li, Math.max(0, caretOffset - prefixLen));
      return true;
    }
    case 'ordered-list': {
      const ol = document.createElement('ol');
      if (match.start !== 1) ol.setAttribute('start', String(match.start));
      const li = document.createElement('li');
      fillTextOrBreak(li, match.rest);
      ol.appendChild(li);
      replaceWith(ol);
      const prefixLen = rawNormalizedLength - match.rest.length;
      setCaretAtTextOffset(li, Math.max(0, caretOffset - prefixLen));
      return true;
    }
    case 'task-list': {
      const ul = document.createElement('ul');
      const li = document.createElement('li');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      if (match.checked) {
        checkbox.checked = true;
        checkbox.setAttribute('checked', '');
      }
      const textNode = document.createTextNode(' ' + match.rest);
      li.append(checkbox, textNode);
      ul.appendChild(li);
      replaceWith(ul);
      const prefixLen = rawNormalizedLength - match.rest.length;
      setCaret(textNode, Math.min(textNode.data.length, 1 + Math.max(0, caretOffset - prefixLen)));
      return true;
    }
    case 'blockquote': {
      const quote = document.createElement('blockquote');
      const p = document.createElement('p');
      fillTextOrBreak(p, match.rest);
      quote.appendChild(p);
      replaceWith(quote);
      const prefixLen = rawNormalizedLength - match.rest.length;
      setCaretAtTextOffset(p, Math.max(0, caretOffset - prefixLen));
      return true;
    }
    case 'thematic-break': {
      const hr = document.createElement('hr');
      const nextP = document.createElement('p');
      nextP.appendChild(document.createElement('br'));
      replaceWith(hr, nextP);
      setCaret(nextP, 0);
      return true;
    }
    case 'code-block': {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      if (match.lang) code.className = `language-${match.lang}`;
      code.appendChild(document.createElement('br'));
      pre.appendChild(code);
      replaceWith(pre);
      setCaret(code, 0);
      return true;
    }
  }
}

/** 尝试对光标前刚闭合的行内 Markdown 语法做实时转换。 */
function tryInlineTransform(blockRoot: HTMLElement, resolveImageUrl: ResolveImageUrl): boolean {
  const selection = window.getSelection();
  if (!selection || !selection.isCollapsed || selection.rangeCount === 0) return false;
  const range = selection.getRangeAt(0);
  if (!blockRoot.contains(range.startContainer)) return false;
  if (range.startContainer.nodeType !== Node.TEXT_NODE) return false;
  if (isInsideCode(range.startContainer, blockRoot)) return false;

  const textNode = range.startContainer as Text;
  const offset = range.startOffset;
  const before = textNode.data.slice(0, offset);
  const after = textNode.data.slice(offset);

  const match = matchInlineEnding(before);
  if (!match) return false;

  const parent = textNode.parentNode;
  if (!parent) return false;

  let inlineEl: HTMLElement;
  switch (match.kind) {
    case 'strong':
      inlineEl = document.createElement('strong');
      inlineEl.textContent = match.text;
      break;
    case 'emphasis':
      inlineEl = document.createElement('em');
      inlineEl.textContent = match.text;
      break;
    case 'delete':
      inlineEl = document.createElement('del');
      inlineEl.textContent = match.text;
      break;
    case 'inline-code':
      inlineEl = document.createElement('code');
      inlineEl.textContent = match.text;
      break;
    case 'link': {
      const anchor = document.createElement('a');
      anchor.setAttribute('href', match.url);
      anchor.textContent = match.text;
      inlineEl = anchor;
      break;
    }
    case 'image': {
      const img = document.createElement('img');
      const resolved = resolveImageUrl(match.url);
      if (resolved) {
        img.setAttribute('src', resolved);
        img.setAttribute('data-cebian-src', match.url);
      } else {
        img.setAttribute('src', match.url);
      }
      img.setAttribute('alt', match.alt);
      inlineEl = img;
      break;
    }
  }

  const prefix = before.slice(0, match.start);
  const trailingText = after.length > 0 ? after : '\u200B';
  const afterNode = document.createTextNode(trailingText);

  if (prefix.length > 0) {
    textNode.data = prefix;
    parent.insertBefore(inlineEl, textNode.nextSibling);
    parent.insertBefore(afterNode, inlineEl.nextSibling);
  } else {
    parent.insertBefore(inlineEl, textNode);
    parent.insertBefore(afterNode, textNode);
    parent.removeChild(textNode);
  }

  // 光标置于行内元素之后：无后缀时落在零宽空格后（脱离格式标签），有后缀时落在后缀开头。
  setCaret(afterNode, after.length > 0 ? 0 : 1);
  return true;
}

/** 在输入事件或 IME 上屏后尝试实时 Markdown 转换（块级优先，其次行内）。 */
function applyLiveMarkdownInput(blockRoot: HTMLElement, resolveImageUrl: ResolveImageUrl): boolean {
  if (tryBlockTransform(blockRoot, 'input')) return true;
  return tryInlineTransform(blockRoot, resolveImageUrl);
}

/** 将块级元素降级为普通段落 <p> 并保留其原有子节点。 */
function unwrapToParagraph(el: HTMLElement): HTMLParagraphElement {
  const p = document.createElement('p');
  while (el.firstChild) p.appendChild(el.firstChild);
  if (!p.firstChild) p.appendChild(document.createElement('br'));
  return p;
}

/** 处理预览编辑内的常用按键（分割线/代码块回车触发、标题回车起新段、块首退格降级等）。 */
function handleLiveMarkdownKeyDown(blockRoot: HTMLElement, event: KeyboardEvent): boolean {
  if (event.isComposing) return false;
  const selection = window.getSelection();
  if (!selection || !selection.isCollapsed || selection.rangeCount === 0) return false;
  const range = selection.getRangeAt(0);
  if (!blockRoot.contains(range.startContainer)) return false;

  if (event.key === 'Enter' && !event.shiftKey) {
    if (tryBlockTransform(blockRoot, 'enter')) {
      event.preventDefault();
      return true;
    }

    // 标题行尾按回车：新建普通段落而非继续保持标题标签。
    const heading = closestWithin(range.startContainer, blockRoot, el => HEADING_TAGS.has(el.tagName));
    if (heading && isCaretAtEnd(heading, range)) {
      event.preventDefault();
      const nextP = document.createElement('p');
      nextP.appendChild(document.createElement('br'));
      heading.parentNode?.insertBefore(nextP, heading.nextSibling);
      setCaret(nextP, 0);
      return true;
    }

    // 空列表项按回车：退出列表到普通段落。
    const listItem = closestWithin(range.startContainer, blockRoot, el => el.tagName === 'LI');
    if (listItem) {
      const text = (listItem.textContent ?? '').replace(/[\u200B\u00A0]/g, '').trim();
      const hasCheckbox = Boolean(listItem.querySelector('input[type="checkbox"]'));
      if (text.length === 0 && (!hasCheckbox || listItem.parentElement?.lastElementChild === listItem)) {
        const list = listItem.parentElement;
        if (list && (list.tagName === 'UL' || list.tagName === 'OL') && list.parentNode) {
          event.preventDefault();
          const nextP = document.createElement('p');
          nextP.appendChild(document.createElement('br'));
          list.removeChild(listItem);
          if (list.children.length === 0) {
            list.parentNode.replaceChild(nextP, list);
          } else {
            list.parentNode.insertBefore(nextP, list.nextSibling);
          }
          setCaret(nextP, 0);
          return true;
        }
      }
    }

    // 引用块末尾空段落按回车：退出引用块到普通段落。
    const quote = closestWithin(range.startContainer, blockRoot, el => el.tagName === 'BLOCKQUOTE');
    if (quote) {
      const paragraph = closestWithin(range.startContainer, quote, el => el.tagName === 'P');
      const isEmptyLine = (paragraph ? paragraph.textContent : quote.textContent)?.replace(/[\u200B\u00A0]/g, '').trim().length === 0;
      if (isEmptyLine && (!paragraph || quote.lastElementChild === paragraph) && quote.parentNode) {
        event.preventDefault();
        const nextP = document.createElement('p');
        nextP.appendChild(document.createElement('br'));
        if (paragraph) quote.removeChild(paragraph);
        if (quote.children.length === 0) {
          quote.parentNode.replaceChild(nextP, quote);
        } else {
          quote.parentNode.insertBefore(nextP, quote.nextSibling);
        }
        setCaret(nextP, 0);
        return true;
      }
    }
    return false;
  }

  if (event.key === 'Backspace') {
    // 标题开头按退格：降级为普通段落。
    const heading = closestWithin(range.startContainer, blockRoot, el => HEADING_TAGS.has(el.tagName));
    if (heading && getCaretTextOffset(heading, range) === 0) {
      event.preventDefault();
      const p = unwrapToParagraph(heading);
      heading.parentNode?.replaceChild(p, heading);
      setCaret(p, 0);
      return true;
    }

    // 列表首项开头按退格：转回普通段落（任务项允许光标位于复选框后的前置空格处）。
    const listItem = closestWithin(range.startContainer, blockRoot, el => el.tagName === 'LI');
    if (listItem) {
      const hasCheckbox = Boolean(listItem.querySelector('input[type="checkbox"]'));
      const atListItemStart = hasCheckbox
        ? getTextBeforeCaret(listItem, range).replace(/[\u200B\u00A0]/g, ' ').trim().length === 0
        : getCaretTextOffset(listItem, range) === 0;
      if (atListItemStart) {
        const list = listItem.parentElement;
        if (list && (list.tagName === 'UL' || list.tagName === 'OL') && list.firstElementChild === listItem && list.parentNode) {
          event.preventDefault();
          listItem.querySelector('input[type="checkbox"]')?.remove();
          // 移除任务项复选框后的单个分隔空格，避免降级段落带出多余前导空格。
          if (hasCheckbox && listItem.firstChild?.nodeType === Node.TEXT_NODE) {
            const firstText = listItem.firstChild as Text;
            if (firstText.data.startsWith(' ') || firstText.data.startsWith('\u00A0')) {
              firstText.data = firstText.data.slice(1);
            }
          }
          const p = unwrapToParagraph(listItem);
          list.removeChild(listItem);
          if (list.children.length === 0) {
            list.parentNode.replaceChild(p, list);
          } else {
            list.parentNode.insertBefore(p, list);
          }
          setCaret(p, 0);
          return true;
        }
      }
    }

    // 引用块首行开头按退格：脱离引用块。
    const quote = closestWithin(range.startContainer, blockRoot, el => el.tagName === 'BLOCKQUOTE');
    if (quote && getCaretTextOffset(quote, range) === 0 && quote.parentNode) {
      event.preventDefault();
      const firstChild = quote.firstElementChild;
      const p = firstChild instanceof HTMLElement ? unwrapToParagraph(firstChild) : unwrapToParagraph(quote);
      if (firstChild) quote.removeChild(firstChild);
      if (quote.children.length === 0) {
        quote.parentNode.replaceChild(p, quote);
      } else {
        quote.parentNode.insertBefore(p, quote);
      }
      setCaret(p, 0);
      return true;
    }
  }

  return false;
}

/** 将焦点移到指定可编辑块的文本末尾（空块落在末尾子元素内部而非块外，便于直接输入）。 */
function focusBlockEnd(blockRoot: HTMLElement): void {
  blockRoot.focus();
  const walker = document.createTreeWalker(blockRoot, NodeFilter.SHOW_TEXT);
  let lastText: Text | null = null;
  let current = walker.nextNode() as Text | null;
  while (current) {
    lastText = current;
    current = walker.nextNode() as Text | null;
  }
  if (lastText) {
    setCaret(lastText, lastText.data.length);
  } else if (blockRoot.lastElementChild) {
    setCaret(blockRoot.lastElementChild, 0);
  } else {
    setCaret(blockRoot, 0);
  }
}

export { applyLiveMarkdownInput, handleLiveMarkdownKeyDown, focusBlockEnd };
export type { ResolveImageUrl };
