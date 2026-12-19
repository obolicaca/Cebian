import { describe, it, expect } from 'vitest';
import { isEditableFileType, editorLanguageOf } from '@/lib/ui/editable-file';

describe('isEditableFileType', () => {
  it('文本类全部可编辑', () => {
    for (const type of ['text', 'markdown', 'structured', 'code', 'html', 'svg']) {
      expect(isEditableFileType(type)).toBe(true);
    }
  });

  it('媒体 / 文档 / 二进制 / 占位只读', () => {
    for (const type of ['image', 'video', 'audio', 'pdf', 'binary', 'tooLarge', 'spreadsheet', 'document', 'unreadable']) {
      expect(isEditableFileType(type)).toBe(false);
    }
  });
});

describe('editorLanguageOf', () => {
  it('已知语言映射到已安装的语言包', () => {
    expect(editorLanguageOf('markdown')).toBe('markdown');
    expect(editorLanguageOf('yaml')).toBe('yaml');
    expect(editorLanguageOf('typescript')).toBe('javascript');
    expect(editorLanguageOf('javascript')).toBe('javascript');
    expect(editorLanguageOf('tsx')).toBe('javascript');
  });

  it('没有语言包的语言退化为纯文本编辑', () => {
    expect(editorLanguageOf('python')).toBeUndefined();
    expect(editorLanguageOf('json')).toBeUndefined();
    expect(editorLanguageOf('xml')).toBeUndefined();
    expect(editorLanguageOf('')).toBeUndefined();
  });
});
