import { describe, expect, it } from 'vitest';
import { selectionSourceLine } from './runner';

describe('selectionSourceLine — VFS 划词对话的来源说明', () => {
  it('生成含文件路径与标题的来源行，指示模型可用文件工具修改', () => {
    const line = selectionSourceLine({ title: 'notes.md', path: '/workspaces/sid/notes.md' });
    expect(line).toContain('/workspaces/sid/notes.md');
    expect(line).toContain('notes.md');
    expect(line).toContain('VFS');
  });

  it('缺省 / 畸形来源返回空串（网页划词行为不变）', () => {
    expect(selectionSourceLine(undefined)).toBe('');
    expect(selectionSourceLine({ title: 'a', path: 'relative.md' })).toBe('');
    expect(selectionSourceLine('notes.md')).toBe('');
    expect(selectionSourceLine({ title: '', path: '/a.md' })).toBe('');
  });
});
