// 划词动作的有界上下文采集（网页内容脚本与 VFS 文件工具条共用）。
// 以「实际选区」为中心从块级元素的渲染文本里截窗口：用 Range 求选区在块内的偏移
// （而非 indexOf 找首次出现），重复短语 / 表格单元格也定位准确。刻意有界：控制
// token、成本与隐私。全程 try/catch，任何 DOM 异常都退回空串（采集永不致命）。

const SIDE_WINDOW = 350;

/** 以选区为中心截内容块文本窗口（两侧各 SIDE_WINDOW 字符，截断处补省略号）。 */
function windowAroundSelection(block: Element, range: Range): string {
  try {
    const blockRange = document.createRange();
    blockRange.selectNodeContents(block);
    const full = blockRange.toString();
    if (!full) return '';

    const prefix = document.createRange();
    prefix.selectNodeContents(block);
    prefix.setEnd(range.startContainer, range.startOffset);
    const center = prefix.toString().length;
    const selectionLength = range.toString().length;

    const start = Math.max(0, center - SIDE_WINDOW);
    const end = Math.min(full.length, center + selectionLength + SIDE_WINDOW);
    const slice = full.slice(start, end).replace(/\s+/g, ' ').trim();
    return (start > 0 ? '…' : '') + slice + (end < full.length ? '…' : '');
  } catch {
    return '';
  }
}

export { windowAroundSelection };
