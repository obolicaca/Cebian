import { describe, expect, it } from 'vitest';
import { readDocumentRange } from './office-read-range';

describe('office attachment reads', () => {
  const text = '## Budget\nA1\t42\nB1\t0\n## Notes\nsecond sheet';

  it('reads a bounded range within the requested sheet', () => {
    const result = readDocumentRange(text, { section: 'Budget', start_line: 2, end_line: 2 }, 100);
    expect(result).toContain('A1\t42');
    expect(result).not.toContain('second sheet');
    expect(result).not.toContain('B1');
  });

  it('returns a continuation position at the next complete line', () => {
    const result = readDocumentRange(text, {}, 15);
    expect(result).toContain('[Continue with start_line=2]');
    expect(readDocumentRange(text, { start_line: 2 }, 100)).toContain('A1\t42');
  });

  it('provides available headings when a requested sheet is missing', () => {
    expect(() => readDocumentRange(text, { section: 'Unknown' }, 100)).toThrow(/Budget[\s\S]+Notes/u);
  });

  it('keeps a numeric zero in the requested cell range', () => {
    const result = readDocumentRange(text, { section: 'Budget', cells: 'B1:B2' }, 100);
    expect(result).toContain('B1\t0');
    expect(result).not.toContain('A1\t42');
  });

  it('allows the rest of an oversized line to be read', () => {
    const long = '123456789';
    expect(readDocumentRange(long, {}, 5)).toContain('start_line=1, start_column=6');
    expect(readDocumentRange(long, { start_line: 1, start_column: 6 }, 5)).toContain('6789');
  });
});
