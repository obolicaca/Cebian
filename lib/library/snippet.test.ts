import { describe, expect, it } from 'vitest';
import { isSnippetSource, snippetSourceLabel } from './snippet';

describe('isSnippetSource — vfs 来源', () => {
  const vfsSource = { kind: 'vfs' as const, path: '/workspaces/11111111-1111-4111-8111-111111111111/notes.md', title: 'notes.md' };

  it('合法 vfs 来源通过（路径规范化后一致）', () => {
    expect(isSnippetSource(vfsSource)).toBe(true);
    expect(isSnippetSource({ ...vfsSource, path: '/workspaces/sid/../sid/notes.md' })).toBe(true);
  });

  it('非法路径 / 空标题 / 根目录拒绝', () => {
    expect(isSnippetSource({ ...vfsSource, path: 'notes.md' })).toBe(false);
    expect(isSnippetSource({ ...vfsSource, path: '/' })).toBe(false);
    expect(isSnippetSource({ ...vfsSource, path: '/workspaces/__proto__/a.md' })).toBe(false);
    expect(isSnippetSource({ ...vfsSource, path: '/tmp/a\0b' })).toBe(false);
    expect(isSnippetSource({ ...vfsSource, title: '  ' })).toBe(false);
  });

  it('既有 web / chat 来源不受影响', () => {
    expect(isSnippetSource({ kind: 'web', url: 'https://example.org/a', title: 'Page' })).toBe(true);
    expect(isSnippetSource({ kind: 'web', url: 'chrome-extension://abc/vfs.html', title: 'Page' })).toBe(false);
    expect(isSnippetSource({
      kind: 'chat', sessionId: '11111111-1111-4111-8111-111111111111', entryId: 'entry-1', title: 'Chat',
    })).toBe(true);
  });

  it('vfs 来源展示文件路径', () => {
    expect(snippetSourceLabel(vfsSource)).toBe(vfsSource.path);
  });
});
