import { describe, expect, it } from 'vitest';
import { tablePreview } from './StructuredView';

describe('delimited file previews', () => {
  it('preserves quoted separators, line breaks, escaped quotes and empty cells', () => {
    expect(tablePreview('\uFEFFname,note\r\na,"x,y\n""z"""\r\nb,', ',').rows)
      .toEqual([['name', 'note'], ['a', 'x,y\n"z"'], ['b', '']]);
    expect(tablePreview('a\t\tb\n', '\t').rows).toEqual([['a', '', 'b']]);
  });
  it('bounds the rendered table and flags malformed quoting', () => {
    const result = tablePreview('x\n'.repeat(201), ',');
    expect(result.rows).toHaveLength(200);
    expect(result.limited).toBe(true);
    expect(() => tablePreview('a,"unfinished', ',')).toThrow();
  });
});
