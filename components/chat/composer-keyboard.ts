import type { EditorView } from '@codemirror/view';

export function composerKeydown(onKeyDown: (event: KeyboardEvent, view: EditorView) => boolean) {
  // Vivaldi 网页面板（macOS 可能报告 Android，Windows 同样复现）里 CodeMirror
  // 延后处理 Enter 时会丢失修饰键，Shift/Ctrl+Enter 被当成裸 Enter 发送。
  // 所有平台统一在捕获阶段用原始事件处理 Enter 并立即 preventDefault。
  const handle = (event: KeyboardEvent, view: EditorView) => {
    if (event.isComposing || event.keyCode === 229 || view.composing) return false;
    return onKeyDown(event, view);
  };
  return {
    keydown: (event: KeyboardEvent, view: EditorView) =>
      event.key !== 'Enter' && handle(event, view),
    listen(view: EditorView) {
      const handlePanelEnter = (event: KeyboardEvent) => {
        if (event.key !== 'Enter' || !event.isTrusted || event.defaultPrevented || event.target !== view.contentDOM) return;
        if (handle(event, view)) event.preventDefault();
      };
      view.contentDOM.addEventListener('keydown', handlePanelEnter, true);
      return () => view.contentDOM.removeEventListener('keydown', handlePanelEnter, true);
    },
  };
}
