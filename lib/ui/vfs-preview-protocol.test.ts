import { describe, expect, it } from 'vitest';
import {
  VFS_PREVIEW_PICKER_RESULT,
  VFS_PREVIEW_SELECTION,
  isPreviewPickMessage,
  isPreviewSelectionMessage,
  translateRect,
} from './vfs-preview-protocol';

const rect = { left: 1, top: 2, width: 3, height: 4 };

describe('isPreviewSelectionMessage', () => {
  it('合法选区通过；空文本视为收起（矩形可省略）', () => {
    expect(isPreviewSelectionMessage({ type: VFS_PREVIEW_SELECTION, text: 'selected', first: rect, last: rect })).toBe(true);
    expect(isPreviewSelectionMessage({ type: VFS_PREVIEW_SELECTION, text: '' })).toBe(true);
  });

  it('非空文本缺矩形 / 矩形畸形拒绝', () => {
    expect(isPreviewSelectionMessage({ type: VFS_PREVIEW_SELECTION, text: 'selected' })).toBe(false);
    expect(isPreviewSelectionMessage({ type: VFS_PREVIEW_SELECTION, text: 'x', first: rect, last: { ...rect, top: NaN } })).toBe(false);
    expect(isPreviewSelectionMessage({ type: 'other', text: '' })).toBe(false);
    expect(isPreviewSelectionMessage(null)).toBe(false);
  });
});

describe('isPreviewPickMessage', () => {
  const pick = {
    type: VFS_PREVIEW_PICKER_RESULT,
    selector: '#a', tagName: 'div', path: 'html > body > div#a',
    attributes: { id: 'a' }, textContent: 'hello',
    rect: { x: 1, y: 2, width: 3, height: 4 },
  };

  it('合法结果通过（textContent 可省略）', () => {
    expect(isPreviewPickMessage(pick)).toBe(true);
    expect(isPreviewPickMessage({ ...pick, textContent: undefined })).toBe(true);
  });

  it('畸形字段拒绝', () => {
    expect(isPreviewPickMessage({ ...pick, rect: { x: 1, y: 2 } })).toBe(false);
    expect(isPreviewPickMessage({ ...pick, attributes: 'id=a' })).toBe(false);
    expect(isPreviewPickMessage({ ...pick, selector: 42 })).toBe(false);
  });
});

describe('translateRect', () => {
  it('平移 left/top，尺寸不变', () => {
    expect(translateRect(rect, 10, 20)).toEqual({ left: 11, top: 22, width: 3, height: 4 });
  });
});
