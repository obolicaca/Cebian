/**
 * CSV/TSV 表格编辑的纯变换与序列化（无 DOM）。
 * 解析复用预览侧 tablePreview 的语法；这里只负责改值/增删行与写回时的引号保真。
 */

type TableRow = string[];

interface DelimitedTable {
  rows: TableRow[];
  /** 源文件使用 CRLF 行尾（写回保持）；否则 LF。 */
  crlf: boolean;
  /** 源文件带 UTF-8 BOM（写回保持）。 */
  bom: boolean;
}

/**
 * 全量解析 CSV/TSV 文本（无预览行数/列数上限）。语法与 tablePreview 一致：
 * 引号包裹、双引号转义、CRLF/LF 行尾；语法错误抛 SyntaxError（调用方回落源码视图）。
 * 编辑写回必须走全量解析——用预览截断后的表格整表写回会静默丢掉超限的行列。
 */
function parseDelimitedTable(text: string, delimiter: string): DelimitedTable {
  const bom = text.startsWith('\uFEFF');
  const source = bom ? text.slice(1) : text;
  const rows: TableRow[] = [];
  let row: string[] = [], cell = '', quoted = false, closed = false;
  function finishCell() {
    row.push(cell);
    cell = ''; closed = false;
  }
  for (let index = 0; index < source.length; index++) {
    const ch = source[index];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (source[index + 1] === '"') { cell += '"'; index++; }
      else { quoted = false; closed = true; }
    } else if (ch === delimiter) finishCell();
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[index + 1] === '\n') index++;
      finishCell(); rows.push(row); row = [];
    } else if (ch === '"' && !cell && !closed) quoted = true;
    else if (closed || ch === '"') throw new SyntaxError(`Unexpected character at ${index + 1}`);
    else cell += ch;
  }
  if (quoted) throw new SyntaxError('Unclosed quoted field');
  if (cell || row.length || closed) { finishCell(); rows.push(row); }
  return { rows, crlf: source.includes('\r\n'), bom };
}

/** 需要引号包裹的字符：分隔符、引号、换行。 */
function quoteCell(value: string, delimiter: string): string {
  if (value.includes(delimiter) || value.includes('"') || value.includes('\n') || value.includes('\r')) {
    return '"' + value.replaceAll('"', '""') + '"';
  }
  return value;
}

function serializeTable(table: DelimitedTable, delimiter: string): string {
  const body = table.rows.map(row => row.map(cell => quoteCell(cell, delimiter)).join(delimiter))
    .join(table.crlf ? '\r\n' : '\n');
  return (table.bom ? '\uFEFF' : '') + body;
}

function setTableCell(rows: TableRow[], rowIndex: number, colIndex: number, value: string): TableRow[] {
  if (rowIndex < 0 || rowIndex >= rows.length) return rows;
  const row = rows[rowIndex];
  if (colIndex < 0 || colIndex >= row.length) return rows;
  return rows.map((existing, index) =>
    index === rowIndex ? existing.map((cell, cellIndex) => (cellIndex === colIndex ? value : cell)) : existing);
}

/** 追加一行空单元格，列数对齐现有最大列数（空表为 1 列）。 */
function appendTableRow(rows: TableRow[]): TableRow[] {
  const columns = Math.max(1, ...rows.map(row => row.length));
  return [...rows, Array.from({ length: columns }, () => '')];
}

function removeTableRow(rows: TableRow[], rowIndex: number): TableRow[] {
  if (rowIndex < 0 || rowIndex >= rows.length) return rows;
  return rows.filter((_, index) => index !== rowIndex);
}

export { parseDelimitedTable, serializeTable, setTableCell, appendTableRow, removeTableRow };
export type { DelimitedTable, TableRow };
