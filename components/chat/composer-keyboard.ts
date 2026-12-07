import type { EditorView } from '@codemirror/view';
import { isApplePlatform } from '@/lib/utils';

export function composerKeydown(onKeyDown: (event: KeyboardEvent, view: EditorView) => boolean) {
  // Vivaldi 的 macOS 网页面板可能报告 Android，CodeMirror 延后处理 Enter 时会丢失修饰键。
  const mobilePanelOnMac = isApplePlatform() && /Android/i.test(navigator.userAgent);
  const handle = (event: KeyboardEvent, view: EditorView) => {
    if (event.isComposing || event.keyCode === 229 || view.composing) return false;
    return onKeyDown(event, view);
  };
  return {
    keydown: (event: KeyboardEvent, view: EditorView) =>
      !(mobilePanelOnMac && event.key === 'Enter') && handle(event, view),
    listen(view: EditorView) {
      if (!mobilePanelOnMac) return;
      const handlePanelEnter = (event: KeyboardEvent) => {
        if (event.key !== 'Enter' || !event.isTrusted || event.defaultPrevented || event.target !== view.contentDOM) return;
        if (handle(event, view)) event.preventDefault();
      };
      view.contentDOM.addEventListener('keydown', handlePanelEnter, true);
      return () => view.contentDOM.removeEventListener('keydown', handlePanelEnter, true);
    },
  };
}
