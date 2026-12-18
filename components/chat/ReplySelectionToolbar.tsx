import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { Bookmark, Copy, Files, GripVertical, MessageSquare, Quote, Search } from 'lucide-react';
import { toast } from 'sonner';
import { t } from '@/lib/i18n';
import { pageActionsConfig, pageInteractionSettings, resolvePageActionsConfig, resolvePageInteractionSettings, type ModelIdentity } from '@/lib/persistence/storage';
import { findPageAction } from '@/lib/page-actions/actions';
import { useStorageItem } from '@/hooks/useStorageItem';
import { openSearchEngine } from '@/lib/page-actions/channel';
import { copyText } from '@/lib/ui/clipboard';
import { selectionToMarkdown } from '@/lib/ui/selection-markdown';
import { ResultCard, SelectionChatCard, type SelectionLines } from './SelectionActionCard';

const SEARCH_VARS = {};
const EDGE = 8;
const GAP = 6;

const gripStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  paddingInline: 2,
  color: 'var(--st-muted, #9aa0aa)',
  cursor: 'grab',
  touchAction: 'none',
};

interface SelectedReply {
  text: string;
  range: Range;
  block: Element;
  center: number;
  rect: DOMRect;
}

export function ReplySelectionToolbar({ root, onQuote, onFavorite, model }: {
  root: RefObject<HTMLDivElement | null>;
  onQuote: (text: string) => boolean;
  onFavorite?: (selection: { entryId: string; text: string; markdown?: string }) => Promise<void>;
  model: ModelIdentity | null;
}) {
  const [selected, setSelected] = useState<SelectedReply | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const dragPosRef = useRef<{ left: number; top: number } | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const draggingRef = useRef(false);
  const ignoredPointerUpRef = useRef<PointerEvent | null>(null);
  const [search, setSearch] = useState<{ text: string; lines: SelectionLines } | null>(null);
  const [chat, setChat] = useState<{ text: string; lines: SelectionLines } | null>(null);
  const [storedActions] = useStorageItem(pageActionsConfig, undefined);
  const chatEnabled = findPageAction(resolvePageActionsConfig(storedActions), 'chat')?.enabled;
  useEffect(() => { if (!chatEnabled) setChat(null); }, [chatEnabled]);

  useEffect(() => () => { dragCleanupRef.current?.(); }, []);

  useEffect(() => {
    const resetDrag = () => {
      dragCleanupRef.current?.();
      dragPosRef.current = null;
    };
    const update = (event: PointerEvent) => {
      if (draggingRef.current) return;
      if (ignoredPointerUpRef.current === event) {
        ignoredPointerUpRef.current = null;
        return;
      }
      ignoredPointerUpRef.current = null;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount !== 1) {
        resetDrag();
        setSelected(null);
        return;
      }
      const range = selection.getRangeAt(0);
      const blockAt = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest('[data-quote-source]');
      const block = blockAt(range.startContainer);
      const text = selection.toString();
      if (!block || !root.current?.contains(block) || block !== blockAt(range.endContainer) || !text.trim()) {
        resetDrag();
        setSelected(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      resetDrag();
      setSelected({ text, block, range: range.cloneRange(), center: (rect.left + rect.right) / 2, rect });
    };
    const dismiss = () => {
      resetDrag();
      setSelected(null);
    };
    const dismissOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') { dismiss(); setSearch(null); setChat(null); } };
    document.addEventListener('pointerup', update);
    const dismissCollapsed = () => { if (window.getSelection()?.isCollapsed) dismiss(); };
    document.addEventListener('selectionchange', dismissCollapsed);
    document.addEventListener('keydown', dismissOnEscape);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerup', update);
      document.removeEventListener('selectionchange', dismissCollapsed);
      document.removeEventListener('keydown', dismissOnEscape);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [root]);

  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selected) return;
    const position = () => {
      // Lay out at the available width, then trim the space past the longest row.
      toolbar.style.width = '';
      const children = Array.from(toolbar.children) as HTMLElement[];
      const bounds = toolbar.getBoundingClientRect();
      const style = getComputedStyle(toolbar);
      const inset = parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth);
      const right = Math.max(...children.map(child => child.getBoundingClientRect().right));
      toolbar.style.width = `${Math.ceil(right - bounds.left + inset)}px`;
      const { offsetWidth: width, offsetHeight: height } = toolbar;
      const custom = dragPosRef.current;
      if (custom) {
        const left = Math.max(EDGE, Math.min(custom.left, window.innerWidth - width - EDGE));
        const top = Math.max(EDGE, Math.min(custom.top, window.innerHeight - height - EDGE));
        dragPosRef.current = { left, top };
        toolbar.style.left = `${left}px`;
        toolbar.style.top = `${top}px`;
        return;
      }
      const above = selected.rect.top - height - GAP;
      const top = above >= EDGE ? above : selected.rect.bottom + GAP;
      toolbar.style.left = `${Math.max(EDGE, Math.min(selected.center - width / 2, window.innerWidth - width - EDGE))}px`;
      toolbar.style.top = `${Math.max(EDGE, Math.min(top, window.innerHeight - height - EDGE))}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(toolbar);
    return () => observer.disconnect();
  }, [selected]);

  const startDrag = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const toolbar = toolbarRef.current;
    if (!toolbar) return;
    e.preventDefault();
    e.stopPropagation();
    dragCleanupRef.current?.();
    const rect = toolbar.getBoundingClientRect();
    const base = { left: rect.left, top: rect.top };
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const el = e.currentTarget;
    draggingRef.current = true;
    el.style.cursor = 'grabbing';
    try {
      el.setPointerCapture(pointerId);
    } catch {
      // 某些环境下 setPointerCapture 可能抛（指针已释放），不影响 window 级拖拽监听
    }
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      const bar = toolbarRef.current;
      if (!bar) return;
      const maxLeft = Math.max(EDGE, window.innerWidth - bar.offsetWidth - EDGE);
      const maxTop = Math.max(EDGE, window.innerHeight - bar.offsetHeight - EDGE);
      const next = {
        left: Math.min(maxLeft, Math.max(EDGE, base.left + (ev.clientX - startX))),
        top: Math.min(maxTop, Math.max(EDGE, base.top + (ev.clientY - startY))),
      };
      dragPosRef.current = next;
      bar.style.left = `${next.left}px`;
      bar.style.top = `${next.top}px`;
    };
    const cleanup = () => {
      draggingRef.current = false;
      el.style.cursor = 'grab';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd, true);
      window.removeEventListener('pointercancel', onEnd, true);
      window.removeEventListener('blur', cleanup);
      el.removeEventListener('lostpointercapture', onLostCapture);
      dragCleanupRef.current = null;
    };
    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (ev.type === 'pointerup') {
        ignoredPointerUpRef.current = ev;
      }
      cleanup();
    };
    const onLostCapture = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      queueMicrotask(() => {
        if (dragCleanupRef.current === cleanup) cleanup();
      });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd, true);
    window.addEventListener('pointercancel', onEnd, true);
    window.addEventListener('blur', cleanup);
    el.addEventListener('lostpointercapture', onLostCapture);
    dragCleanupRef.current = cleanup;
  }, []);

  if (chat && chatEnabled) return <SelectionChatCard {...chat} model={model} onClose={() => setChat(null)} copyText={copyText} inSidebar />;
  if (search) return <ResultCard actionId="search" title={t('pageActions.toolbar.search')} text={search.text}
    vars={SEARCH_VARS} lines={search.lines} onClose={() => setSearch(null)} copyText={(value) => copyText(value)} inSidebar />;
  if (!selected) return null;
  const { text, range, block } = selected;
  const entryId = block.closest<HTMLElement>('[data-message-entry-id]')?.dataset.messageEntryId;
  const dismiss = () => {
    dragCleanupRef.current?.();
    dragPosRef.current = null;
    setSelected(null);
    window.getSelection()?.removeAllRanges();
  };
  const classes = 'cebian-toolbar-button';
  return (
    <div ref={toolbarRef} role="toolbar" aria-label={t('chat.selectionActions')} className="cebian-selection-toolbar z-40"
      onPointerUp={(event) => event.stopPropagation()} onMouseDown={(event) => event.preventDefault()}>
      <div style={gripStyle} onPointerDown={startDrag} aria-hidden="true">
        <GripVertical size={14} />
      </div>
      <button type="button" className={classes} title={t('chat.copyPlainText')} onClick={() => {
        dismiss();
        void copyText(text);
      }}><Copy />{t('common.copy')}</button>
      <button type="button" className={classes} title={t('chat.copySelectionMarkdown')} onClick={() => {
        try {
          const markdown = selectionToMarkdown(range, block);
          dismiss();
          void copyText(markdown || text);
        } catch {
          toast.error(t('common.copyFailed'));
        }
      }}><Files />{t('chat.copySelectionMarkdownShort')}</button>
      <button type="button" className={classes} onClick={() => {
        let quoted = text;
        try {
          quoted = selectionToMarkdown(range, block) || text;
        } catch {
          // Fallback to plain selected text if Markdown conversion throws.
        }
        if (onQuote(quoted)) dismiss();
      }}><Quote />{t('chat.quoteSelection')}</button>
      <button type="button" className={classes} onClick={async (event) => {
        if (!event.nativeEvent.isTrusted) return;
        const rects = selected.range.getClientRects();
        const fallback = selected.range.getBoundingClientRect();
        try {
          const { searchMode } = resolvePageInteractionSettings(await pageInteractionSettings.getValue());
          if (searchMode === 'ai') {
            setSearch({ text, lines: { first: rects[0] ?? fallback, last: rects[rects.length - 1] ?? fallback } });
            dismiss();
            return;
          }
          const outcome = await openSearchEngine(text);
          if (outcome === 'opened') dismiss();
          else toast.error(t(outcome === 'disabled' ? 'settings.chat.search.allDisabled' : 'errors.openTabFailed'));
        } catch {
          toast.error(t('errors.openTabFailed'));
        }
      }}><Search />{t('common.search')}</button>
      {chatEnabled && <button type="button" className={classes} onClick={(event) => {
        if (!event.nativeEvent.isTrusted) return;
        const rect = selected.range.getBoundingClientRect();
        setChat({ text, lines: { first: rect, last: rect } });
        dismiss();
      }}><MessageSquare />{t('pageActions.toolbar.chat')}</button>}
      {onFavorite && entryId && <button type="button" className={classes} onClick={() => {
        let markdown: string | undefined;
        try { markdown = selectionToMarkdown(range, block, true); } catch {
          // 转换失败时仍可收藏原始文本。
        }
        dismiss();
        void onFavorite({ entryId, text, markdown });
      }}><Bookmark />{t('vfs.library.favorite')}</button>}
    </div>
  );
}
