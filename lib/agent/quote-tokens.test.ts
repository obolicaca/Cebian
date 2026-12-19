import { describe, expect, it } from 'vitest';
import { findQuoteTokens, quoteToken } from './quote-tokens';

describe('quoteToken — VFS 文件来源', () => {
  it('带来源时生成 snippet 胶囊（标题=文件名，source.url=VFS 预览地址）', () => {
    const url = 'chrome-extension://abc/vfs.html#%2Fworkspaces%2Fsid%2Fnotes.md';
    const token = quoteToken('selected passage', { title: 'notes.md', url });
    expect(token.startsWith('⟦cebian-snippet:')).toBe(true);
    const [parsed] = findQuoteTokens(token);
    expect(parsed.title).toBe('notes.md');
    expect(parsed.quote).toBe('selected passage');
    expect(parsed.source).toEqual({ title: 'notes.md', url });
  });

  it('不带来源时保持既有裸引用胶囊格式', () => {
    const token = quoteToken('plain text');
    expect(token.startsWith('⟦cebian-quote:')).toBe(true);
    const [parsed] = findQuoteTokens(token);
    expect(parsed.title).toBeUndefined();
    expect(parsed.quote).toBe('plain text');
    expect(parsed.source).toBeUndefined();
  });
});
