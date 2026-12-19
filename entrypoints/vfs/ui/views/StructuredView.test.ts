import { describe, expect, it } from 'vitest';
import { formatJsonSource, tablePreview } from './StructuredView';
import { parseDelimitedTable, serializeTable, setTableCell, appendTableRow, removeTableRow } from '@/lib/content/delimited-table';

describe('delimited table editing round-trips', () => {
  it('单元格改值后序列化保持引号/转义/换行保真', () => {
    const source = 'name,note\r\na,"x,y\n""z"""\r\nb,';
    const table = parseDelimitedTable(source, ',');
    const edited = setTableCell(table.rows, 1, 1, 'plain');
    const output = serializeTable({ ...table, rows: edited }, ',');
    expect(tablePreview(output, ',').rows).toEqual([['name', 'note'], ['a', 'plain'], ['b', '']]);
  });

  it('含分隔符/引号/换行的新值被正确引号化', () => {
    const table = parseDelimitedTable('a', ',');
    const edited = setTableCell(table.rows, 0, 0, 'x,y "q"\nz');
    const output = serializeTable({ ...table, rows: edited }, ',');
    expect(tablePreview(output, ',').rows).toEqual([['x,y "q"\nz']]);
  });

  it('追加行按现有列数补空单元格，删除行不影响其余行', () => {
    const rows = [['h1', 'h2'], ['a', 'b']];
    const appended = appendTableRow(rows);
    expect(appended).toEqual([['h1', 'h2'], ['a', 'b'], ['', '']]);
    expect(removeTableRow(appended, 1)).toEqual([['h1', 'h2'], ['', '']]);
  });

  it('空表追加行得到单单元格行；越界操作原样返回', () => {
    expect(appendTableRow([])).toEqual([['']]);
    const rows = [['a']];
    expect(setTableCell(rows, 5, 0, 'x')).toEqual(rows);
    expect(removeTableRow(rows, 9)).toEqual(rows);
  });

  it('TSV 用制表符分隔且值内制表符被引号化', () => {
    const table = parseDelimitedTable('x\tc', '\t');
    const edited = setTableCell(table.rows, 0, 0, 'a\tb');
    const output = serializeTable({ ...table, rows: edited }, '\t');
    expect(tablePreview(output, '\t').rows).toEqual([['a\tb', 'c']]);
  });

  it('全量解析不受预览截断影响：超限行编辑写回不丢数据', () => {
    const source = Array.from({ length: 260 }, (_, index) => `r${index},v${index}`).join('\n');
    const preview = tablePreview(source, ',');
    expect(preview.rows).toHaveLength(200);
    expect(preview.rowLimit).toBe(true);
    const table = parseDelimitedTable(source, ',');
    expect(table.rows).toHaveLength(260);
    const edited = setTableCell(table.rows, 0, 1, 'changed');
    const output = serializeTable({ ...table, rows: edited }, ',');
    const reparsed = parseDelimitedTable(output, ',');
    expect(reparsed.rows).toHaveLength(260);
    expect(reparsed.rows[0]).toEqual(['r0', 'changed']);
    expect(reparsed.rows[259]).toEqual(['r259', 'v259']);
  });

  it('全量解析保留超列部分；LF 行尾与 BOM 写回保持', () => {
    const wide = 'a,'.repeat(119) + 'z';
    const table = parseDelimitedTable('\uFEFF' + wide + '\nb,c', ',');
    expect(table.bom).toBe(true);
    expect(table.crlf).toBe(false);
    expect(table.rows[0]).toHaveLength(120);
    const edited = setTableCell(table.rows, 0, 119, 'last');
    const output = serializeTable({ ...table, rows: edited }, ',');
    expect(output.startsWith('\uFEFF')).toBe(true);
    expect(output).not.toContain('\r\n');
    const reparsed = parseDelimitedTable(output, ',');
    expect(reparsed.rows[0][119]).toBe('last');
    expect(reparsed.rows[1]).toEqual(['b', 'c']);
  });

  it('畸形引号全量解析抛错（编辑器回落只读）', () => {
    expect(() => parseDelimitedTable('a,"unfinished', ',')).toThrow(SyntaxError);
  });
});

describe('delimited file previews', () => {
  it('preserves quoted separators, line breaks, escaped quotes and empty cells', () => {
    expect(tablePreview('\uFEFFname,note\r\na,"x,y\n""z"""\r\nb,', ',').rows)
      .toEqual([['name', 'note'], ['a', 'x,y\n"z"'], ['b', '']]);
    expect(tablePreview('a\t\tb\n', '\t').rows).toEqual([['a', '', 'b']]);
  });
  it('bounds the rendered table and flags malformed quoting', () => {
    const result = tablePreview('x\n'.repeat(201), ',');
    expect(result.rows).toHaveLength(200);
    expect(result.rowLimit).toBe(true);
    expect(result.columnLimit).toBe(false);
    expect(tablePreview('x,'.repeat(100), ',').columnLimit).toBe(true);
    expect(tablePreview('x\n'.repeat(200), ',').rowLimit).toBe(false);
    expect(() => tablePreview('a,"unfinished', ',')).toThrow();
  });
});

it('preserves numeric lexemes, escaped strings and duplicate keys while formatting JSON', () => {
  const input = '{"id":9007199254740993,"id":[-0,1.00,1e+3000,"a,\\\"b",{}]}';
  expect(formatJsonSource(input).replace(/\s/g, '')).toBe(input);
  expect(() => formatJsonSource('[123,]')).toThrow();
});
