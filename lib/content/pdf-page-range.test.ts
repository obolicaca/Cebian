import { describe, expect, it } from 'vitest';
import { parsePageRange, validatePageRangeSpec } from '@/lib/content/pdf-page-range';

describe('pdf-page-range', () => {
  it('returns all pages when spec is undefined or whitespace', () => {
    expect(parsePageRange(undefined, 4)).toEqual([1, 2, 3, 4]);
    expect(parsePageRange('', 3)).toEqual([1, 2, 3]);
    expect(parsePageRange('   ', 2)).toEqual([1, 2]);
    expect(parsePageRange(undefined, 0)).toEqual([]);
  });

  it('parses single pages, ranges, reversed ranges, duplicates, and clamps to pageCount', () => {
    expect(parsePageRange('2', 5)).toEqual([2]);
    expect(parsePageRange('1-3, 5, 2-4', 5)).toEqual([1, 2, 3, 4, 5]);
    expect(parsePageRange('4-2', 5)).toEqual([2, 3, 4]);
    expect(parsePageRange('0-2, 4-999999999', 5)).toEqual([1, 2, 4, 5]);
    expect(parsePageRange('0, 99', 5)).toEqual([]);
  });

  it('rejects malformed page range syntax in parsePageRange and validatePageRangeSpec', () => {
    for (const invalid of ['abc', '1-', '-3', '1-2-3', '1,foo', '1.5']) {
      expect(() => parsePageRange(invalid, 5), invalid).toThrow(/Invalid page range/i);
      expect(() => validatePageRangeSpec(invalid), invalid).toThrow(/Invalid page range/i);
    }
    for (const emptyOrDangling of ['', '   ', ',', '1,,2', '1,', ',2']) {
      expect(() => validatePageRangeSpec(emptyOrDangling), emptyOrDangling).toThrow();
    }
    for (const valid of ['1', '1-3', '2,5', '1 - 3, 7, 10-12']) {
      expect(() => validatePageRangeSpec(valid), valid).not.toThrow();
    }
  });
});
