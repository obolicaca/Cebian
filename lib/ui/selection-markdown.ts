import TurndownService from 'turndown';
import { highlightedCodeBlock, strikethrough, taskListItems } from 'turndown-plugin-gfm';

const TABLE_CELL_TAGS = new Set(['TD', 'TH']);
const IGNORED_SELECTOR = 'button, [data-copy-ignore]';

function getOwnRows(table: HTMLTableElement): HTMLTableRowElement[] {
  return Array.from(table.querySelectorAll('tr')).filter((row) => row.closest('table') === table);
}

function getRowCells(row: HTMLTableRowElement): HTMLTableCellElement[] {
  return Array.from(row.children).filter(
    (child): child is HTMLTableCellElement => TABLE_CELL_TAGS.has(child.tagName),
  );
}

function isIgnoredElement(el: Element): boolean {
  return el.matches(IGNORED_SELECTOR);
}

function isNodeMeaningful(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) {
    return Boolean(node.textContent?.trim());
  }
  if (!(node instanceof Element)) return false;
  if (isIgnoredElement(node)) return false;
  if (/^(IMG|INPUT|SVG)$/.test(node.tagName)) return true;
  for (const child of Array.from(node.childNodes)) {
    if (isNodeMeaningful(child)) return true;
  }
  return false;
}

function isCellEmpty(cell: Element): boolean {
  for (const child of Array.from(cell.childNodes)) {
    if (isNodeMeaningful(child)) return false;
  }
  return true;
}

function closestCell(node: Node | null | undefined): HTMLTableCellElement | null {
  if (!node) return null;
  const el = node instanceof Element ? node : node.parentElement;
  return el?.closest<HTMLTableCellElement>('td, th') ?? null;
}

function isInsideIgnored(node: Node, stopAt: Element): boolean {
  let cur: Element | null = node instanceof Element ? node : node.parentElement;
  while (cur && cur !== stopAt) {
    if (isIgnoredElement(cur)) return true;
    cur = cur.parentElement;
  }
  return false;
}

/** 判断选区起点 `(container, offset)` 之后到所属单元格末尾之间是否不含任何有效文本或媒体。 */
function isSliceEmptyToCellEnd(cell: HTMLTableCellElement, container: Node, offset: number): boolean {
  if (isInsideIgnored(container, cell)) {
    // 起点落在被忽略的装饰子节点内时，仅检查该忽略节点之后的兄弟内容。
  } else if (container.nodeType === Node.TEXT_NODE) {
    if ((container.textContent ?? '').slice(offset).trim()) return false;
  } else if (container instanceof Element) {
    const children = container.childNodes;
    for (let i = offset; i < children.length; i++) {
      if (isNodeMeaningful(children[i])) return false;
    }
  }
  let cur: Node | null = container;
  while (cur && cur !== cell) {
    let sibling = cur.nextSibling;
    while (sibling) {
      if (isNodeMeaningful(sibling)) return false;
      sibling = sibling.nextSibling;
    }
    cur = cur.parentNode;
  }
  return true;
}

/** 判断单元格开头到选区终点 `(container, offset)` 之间是否不含任何有效文本或媒体。 */
function isSliceEmptyFromCellStart(cell: HTMLTableCellElement, container: Node, offset: number): boolean {
  if (isInsideIgnored(container, cell)) {
    // 终点落在被忽略的装饰子节点内时，仅检查该忽略节点之前的兄弟内容。
  } else if (container.nodeType === Node.TEXT_NODE) {
    if ((container.textContent ?? '').slice(0, offset).trim()) return false;
  } else if (container instanceof Element) {
    const children = container.childNodes;
    const end = Math.min(offset, children.length);
    for (let i = 0; i < end; i++) {
      if (isNodeMeaningful(children[i])) return false;
    }
  }
  let cur: Node | null = container;
  while (cur && cur !== cell) {
    let sibling = cur.previousSibling;
    while (sibling) {
      if (isNodeMeaningful(sibling)) return false;
      sibling = sibling.previousSibling;
    }
    cur = cur.parentNode;
  }
  return true;
}

interface PhantomBoundaryFlags {
  hasPhantomStartCell: boolean;
  hasPhantomEndCell: boolean;
}

/**
 * 基于真实源 DOM 中的 `range` 起止边界，精准识别拖拽/三击擦碰相邻单元格偏移 0
 * 产生的空白占位格，避免误删真实表格中原本就为空的角落单元格。
 */
function detectPhantomBoundaryCells(range: Range): PhantomBoundaryFlags {
  const startCell = closestCell(range.startContainer);
  const endCell = closestCell(range.endContainer);
  if (!startCell && !endCell) {
    return { hasPhantomStartCell: false, hasPhantomEndCell: false };
  }
  if (startCell && startCell === endCell) {
    return { hasPhantomStartCell: false, hasPhantomEndCell: false };
  }

  const hasPhantomStartCell =
    startCell !== null &&
    typeof range.startOffset === 'number' &&
    !isCellEmpty(startCell) &&
    isSliceEmptyToCellEnd(startCell, range.startContainer, range.startOffset);

  const grazedSameRowEndBoundary =
    startCell !== null &&
    endCell !== null &&
    startCell !== endCell &&
    startCell.parentElement === endCell.parentElement &&
    range.endContainer === endCell &&
    range.endOffset === 0;

  const hasPhantomEndCell =
    endCell !== null &&
    typeof range.endOffset === 'number' &&
    (!isCellEmpty(endCell) || grazedSameRowEndBoundary) &&
    isSliceEmptyFromCellStart(endCell, range.endContainer, range.endOffset);

  return { hasPhantomStartCell, hasPhantomEndCell };
}

function isHeadingRow(row: HTMLTableRowElement | undefined): boolean {
  if (!row) return false;
  const cells = getRowCells(row);
  if (cells.length === 0) return false;
  const parent = row.parentElement;
  if (!parent || parent.tagName === 'TFOOT') return false;
  const table = row.closest('table');
  if (table) {
    const firstNonFooterRow = getOwnRows(table).find((r) => r.parentElement?.tagName !== 'TFOOT');
    if (firstNonFooterRow !== row) return false;
  } else if (parent.firstElementChild !== row) {
    return false;
  }
  return parent.tagName === 'THEAD' || cells.every((cell) => cell.tagName === 'TH');
}

function removeEmptyRowsAndSections(table: HTMLTableElement): void {
  for (const row of getOwnRows(table)) {
    if (getRowCells(row).length === 0) row.remove();
  }
  for (const section of Array.from(table.children)) {
    if (/^(THEAD|TBODY|TFOOT)$/.test(section.tagName) && section.querySelectorAll('tr').length === 0) {
      section.remove();
    }
  }
}

/**
 * 清理浏览器 `range.cloneContents()` 在表格边界带出的空占位单元格与空行；
 * 若清理后整张表只剩 1 个单元格，则保留非空 `<caption>` 并直接解包为普通行内内容，
 * 避免单格划词（包括三击/边界擦碰 `<td>` 或 `<th>`）被包装成表格语法。
 */
function normalizeTableFragments(container: HTMLElement, phantom: PhantomBoundaryFlags): void {
  const allCells = Array.from(container.querySelectorAll<HTMLTableCellElement>('td, th'));
  const firstCell = allCells[0] ?? null;
  const lastCell = allCells[allCells.length - 1] ?? null;

  if (phantom.hasPhantomStartCell && firstCell && isCellEmpty(firstCell)) {
    firstCell.remove();
  }
  if (phantom.hasPhantomEndCell && lastCell && lastCell !== firstCell && isCellEmpty(lastCell)) {
    lastCell.remove();
  }

  const tables = Array.from(container.querySelectorAll('table')).reverse();
  for (const table of tables) {
    removeEmptyRowsAndSections(table);

    const rows = getOwnRows(table);
    if (rows.length === 0) {
      const caption = Array.from(table.children).find((child) => child.tagName === 'CAPTION');
      if (caption && isNodeMeaningful(caption)) {
        const p = document.createElement('p');
        p.append(...Array.from(caption.childNodes));
        table.replaceWith(p);
      } else {
        table.remove();
      }
      continue;
    }

    // 仅剩单个单元格时直接解包为普通内容（同时保留非空 caption，避免丢失文本）
    if (rows.length === 1) {
      const cells = getRowCells(rows[0]);
      if (cells.length === 1) {
        const wrapper = document.createElement('div');
        wrapper.append(...Array.from(cells[0].childNodes));
        const caption = Array.from(table.children).find((child) => child.tagName === 'CAPTION');
        if (caption && isNodeMeaningful(caption)) {
          const p = document.createElement('p');
          p.append(...Array.from(caption.childNodes));
          table.replaceWith(p, wrapper);
        } else {
          table.replaceWith(wrapper);
        }
      }
    }
  }
}

function escapeTableCell(content: string): string {
  return content
    .trim()
    .replace(/\s*\r?\n+\s*/gu, ' ')
    .replace(/(\\*)\|/gu, (_match, slashes: string) =>
      slashes.length % 2 === 0 ? `${slashes}\\|` : `${slashes}|`,
    );
}

function formatTableCell(content: string, index: number): string {
  const prefix = index === 0 ? '| ' : ' ';
  return `${prefix}${content} |`;
}

function cellAlignmentMarker(cell: HTMLTableCellElement): string {
  const raw = (cell.getAttribute('align') || cell.style?.textAlign || '').toLowerCase().trim();
  if (raw === 'left') return ':---';
  if (raw === 'right') return '---:';
  if (raw === 'center') return ':---:';
  return '---';
}

/**
 * 将所有表格统一转为干净的 Markdown 语法：
 * - 含表头行（`<thead>` 首行或表格首行全 `<th>`）时输出标准 GFM 表格（带对齐分隔行）；
 * - 无表头行的局部选区输出干净的 Markdown 表格行（`| a | b |`），绝不回退输出原始 `<table>` HTML/CSS。
 */
function markdownTables(turndownService: TurndownService): void {
  turndownService.addRule('tableCell', {
    filter: ['th', 'td'],
    replacement(content, node) {
      const row = node.parentElement;
      const cells = row ? getRowCells(row as HTMLTableRowElement) : [];
      const index = Math.max(0, cells.indexOf(node as HTMLTableCellElement));
      return formatTableCell(escapeTableCell(content), index);
    },
  });

  turndownService.addRule('tableRow', {
    filter: 'tr',
    replacement(content, node) {
      const row = node as HTMLTableRowElement;
      const cells = getRowCells(row);
      if (cells.length === 0) return '';
      const line = content.trim();
      if (!line) return '';
      if (!isHeadingRow(row)) return `\n${line}`;
      const separator = cells.map((cell, index) => formatTableCell(cellAlignmentMarker(cell), index)).join('');
      return `\n${line}\n${separator}`;
    },
  });

  turndownService.addRule('tableSection', {
    filter: ['thead', 'tbody', 'tfoot'],
    replacement(content) {
      return content;
    },
  });

  turndownService.addRule('table', {
    filter: 'table',
    replacement(content) {
      const cleaned = content.replace(/\n{2,}/gu, '\n').trim();
      return cleaned ? `\n\n${cleaned}\n\n` : '';
    },
  });
}

function selectionToMarkdown(range: Range, block: Element, textOnly = false): string {
  const phantom = detectPhantomBoundaryCells(range);
  let contents: Node = range.cloneContents();
  let ancestor = range.commonAncestorContainer instanceof Element
    ? range.commonAncestorContainer
    : range.commonAncestorContainer.parentElement;
  while (ancestor && ancestor !== block) {
    // 选区完全落在单个表格单元格内部时，保留单元格内的行内格式（如 code / strong / a），
    // 不再向上套上 td/tr/tbody/table，避免单格划词被包装成表格。
    if (TABLE_CELL_TAGS.has(ancestor.tagName)) break;
    const wrapper = ancestor.cloneNode(false);
    wrapper.appendChild(contents);
    contents = wrapper;
    ancestor = ancestor.parentElement;
  }
  const container = document.createElement('div');
  container.appendChild(contents);
  const original = container.textContent;
  container.querySelectorAll(IGNORED_SELECTOR).forEach((node) => node.remove());
  if (textOnly) {
    container.querySelectorAll('img, picture, video, audio, script, style, iframe, [hidden]').forEach((node) => node.remove());
    if (container.textContent?.replace(/\s+/gu, ' ').trim() !== original?.replace(/\s+/gu, ' ').trim()) return '';
    if (/^https?:/iu.test(document.baseURI)) {
      for (const link of container.querySelectorAll<HTMLAnchorElement>('a[href]')) link.setAttribute('href', link.href);
    }
  }
  normalizeTableFragments(container, phantom);
  const converter = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  converter.use([highlightedCodeBlock, strikethrough, markdownTables, taskListItems]);
  return converter.turndown(container);
}

export { selectionToMarkdown };
