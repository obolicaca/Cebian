/**
 * VFS 文件的可编辑性判定与编辑器语言映射（纯逻辑）。
 * 媒体 / 文档 / 二进制只读；文本类全部可编辑，双视图类型在预览态也可直接编辑。
 */
import type { CodeMirrorLanguage } from '@/components/editor/CodeMirrorEditor';

/** 可直接编辑的文件类型（与 FileMedia 的文本变体一一对应）。 */
const EDITABLE_TYPES = new Set(['text', 'markdown', 'structured', 'code', 'html', 'svg']);

function isEditableFileType(type: string): boolean {
  return EDITABLE_TYPES.has(type);
}

/** highlight.js 语言 id / 扩展名 → CodeMirror 语言包。仓库只装了 markdown / yaml /
 *  javascript 三个语言包；其余语言退化为无语法高亮的纯文本编辑（不引新依赖）。 */
function editorLanguageOf(langOrExt: string): CodeMirrorLanguage | undefined {
  switch (langOrExt) {
    case 'markdown':
    case 'md':
      return 'markdown';
    case 'yaml':
    case 'yml':
      return 'yaml';
    case 'javascript':
    case 'typescript':
    case 'js':
    case 'jsx':
    case 'ts':
    case 'tsx':
    case 'mjs':
    case 'cjs':
    case 'mts':
    case 'cts':
      return 'javascript';
    default:
      return undefined;
  }
}

export { isEditableFileType, editorLanguageOf };
