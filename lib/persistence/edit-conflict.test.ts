import { describe, it, expect } from 'vitest';
import { resolveExternalChange } from '@/lib/persistence/edit-conflict';

describe('resolveExternalChange', () => {
  it('无未保存改动 → 静默刷新到最新', () => {
    expect(resolveExternalChange({ dirty: false, externalContent: 'new', savedContent: 'old' })).toBe('reload');
  });

  it('无未保存改动且外部内容等于基线 → 忽略', () => {
    expect(resolveExternalChange({ dirty: false, externalContent: 'old', savedContent: 'old' })).toBe('ignore');
  });

  it('空文件是合法外部内容，不与读取失败混淆', () => {
    expect(resolveExternalChange({ dirty: false, externalContent: '', savedContent: 'old' })).toBe('reload');
    expect(resolveExternalChange({ dirty: true, externalContent: '', savedContent: '' })).toBe('ignore');
  });

  it('有未保存改动且外部内容与已保存基线不同 → 冲突', () => {
    expect(resolveExternalChange({ dirty: true, externalContent: 'new', savedContent: 'old' })).toBe('conflict');
  });

  it('有未保存改动但外部内容与已保存基线一致（自写回声）→ 忽略', () => {
    expect(resolveExternalChange({ dirty: true, externalContent: 'old', savedContent: 'old' })).toBe('ignore');
  });

  it('外部读取失败（文件被删/不可读）→ 交由调用方处理缺失，不在本判定内', () => {
    expect(resolveExternalChange({ dirty: true, externalContent: null, savedContent: 'old' })).toBe('missing');
    expect(resolveExternalChange({ dirty: false, externalContent: null, savedContent: 'old' })).toBe('missing');
  });
});
