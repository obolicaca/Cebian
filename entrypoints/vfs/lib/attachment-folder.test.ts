import { describe, expect, it } from 'vitest';
import { lookupAttachment } from './attachment-folder';

const files = ['a/x.md', 'ab/x.md', 'a/sub/y.txt', 'file.txt'].map(path => ({ path, blob: new Blob([path]) }));

describe('local attachment directory', () => {
  it('counts descendants but lists only immediate children, even for one file', () => {
    expect(lookupAttachment(files, '/a')).toMatchObject({
      count: 2, entries: [{ name: 'x.md', isDir: false, size: 6 }, { name: 'sub', isDir: true }],
    });
    expect(lookupAttachment(files.slice(0, 1), '/')).toMatchObject({ count: 1, entries: [{ name: 'a', isDir: true }] });
  });

  it('resolves the exact member and rejects traversal and missing entries', () => {
    expect(lookupAttachment(files, '/ab/x.md')).toBe(files[1]);
    for (const path of ['/a/../ab/x.md', '/a//x.md', '/x.md', 'a/x.md', '/home/user', '/a/']) {
      expect(lookupAttachment(files, path)).toBeUndefined();
    }
  });
});
