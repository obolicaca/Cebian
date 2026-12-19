import { describe, expect, it } from 'vitest';
import { favoriteIdentity, validateFavorites } from './favorite-backup';

const vfsFavorite = {
  kind: 'snippet' as const,
  id: '11111111-1111-4111-8111-111111111111',
  title: 'selected text',
  savedAt: 1,
  text: 'selected text',
  source: { kind: 'vfs' as const, path: '/workspaces/22222222-2222-4222-8222-222222222222/a.md', title: 'a.md' },
};

describe('favoriteIdentity — vfs 摘录', () => {
  it('按规范化路径 + 文本去重（换行归一）', () => {
    const identity = favoriteIdentity(vfsFavorite);
    expect(favoriteIdentity({
      ...vfsFavorite,
      text: 'selected text',
      source: { ...vfsFavorite.source, path: '/workspaces/22222222-2222-4222-8222-222222222222/../22222222-2222-4222-8222-222222222222/a.md' },
    })).toBe(identity);
    expect(favoriteIdentity({ ...vfsFavorite, text: 'other' })).not.toBe(identity);
  });
});

describe('validateFavorites — vfs 摘录', () => {
  it('合法 vfs 摘录通过备份校验', () => {
    expect(validateFavorites([{ favorite: vfsFavorite, assets: {} }], {})).toBe(true);
  });

  it('vfs 摘录不允许携带 sessionId / 附件资产', () => {
    expect(validateFavorites([{ favorite: { ...vfsFavorite, sessionId: '22222222-2222-4222-8222-222222222222' }, assets: {} }], {})).toBe(false);
    expect(validateFavorites([{ favorite: vfsFavorite, assets: { '/x': 'file' } }], { [`${vfsFavorite.id}/x`]: new Uint8Array() })).toBe(false);
  });

  it('非法来源路径拒绝', () => {
    expect(validateFavorites([{ favorite: { ...vfsFavorite, source: { ...vfsFavorite.source, path: 'a.md' } }, assets: {} }], {})).toBe(false);
  });
});
