import { describe, expect, it } from 'vitest';
import { formatJsonSource, tablePreview } from './StructuredView';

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
