import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Copy, Files, MessageSquare, Quote, Search } from 'lucide-react';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { toast } from 'sonner';
import { t } from '@/lib/i18n';
import { pageActionsConfig, pageInteractionSettings, resolvePageActionsConfig, resolvePageInteractionSettings, type ModelIdentity } from '@/lib/persistence/storage';
import { findPageAction } from '@/lib/page-actions/actions';
import { useStorageItem } from '@/hooks/useStorageItem';
import { openSearchEngine } from '@/lib/page-actions/channel';
import { copyText } from '@/lib/ui/clipboard';
import { ResultCard, SelectionChatCard, type SelectionLines } from './SelectionActionCard';

const SEARCH_VARS = {};

interface SelectedReply {
  text: string;
  range: Range;
  block: Element;
  center: number;
  rect: DOMRect;
}

function selectionToMarkdown({ range, block }: SelectedReply): string {
  let contents: Node = range.cloneContents();
  // A Range inside a single formatted element does not clone that element.
  let ancestor = range.commonAncestorContainer instanceof Element
    ? range.commonAncestorContainer
    : range.commonAncestorContainer.parentElement;
  while (ancestor && ancestor !== block) {
    const wrapper = ancestor.cloneNode(false);
    wrapper.appendChild(contents);
    contents = wrapper;
    ancestor = ancestor.parentElement;
  }
  const container = document.createElement('div');
  container.appendChild(contents);
  container.querySelectorAll('button, [data-copy-ignore]').forEach((node) => node.remove());
  const converter = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  converter.use(gfm);
  return converter.turndown(container);
}

export function ReplySelectionToolbar({ root, onQuote, model }: {
  root: RefObject<HTMLDivElement | null>;
  onQuote: (text: string) => boolean;
  model: ModelIdentity | null;
}) {
  const [selected, setSelected] = useState<SelectedReply | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState<{ text: string; lines: SelectionLines } | null>(null);
  const [chat, setChat] = useState<{ text: string; lines: SelectionLines } | null>(null);
  const [storedActions] = useStorageItem(pageActionsConfig, undefined);
  const chatEnabled = findPageAction(resolvePageActionsConfig(storedActions), 'chat')?.enabled;
  useEffect(() => { if (!chatEnabled) setChat(null); }, [chatEnabled]);

  useEffect(() => {
    const update = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount !== 1) {
        setSelected(null);
        return;
      }
      const range = selection.getRangeAt(0);
      const blockAt = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest('[data-quote-source]');
      const block = blockAt(range.startContainer);
      const text = selection.toString();
      if (!block || !root.current?.contains(block) || block !== blockAt(range.endContainer) || !text.trim()) {
        setSelected(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      setSelected({ text, block, range: range.cloneRange(), center: (rect.left + rect.right) / 2, rect });
    };
    const dismiss = () => setSelected(null);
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
      const edge = 8;
      const gap = 6;
      // Lay out at the available width, then trim the space past the longest row.
      toolbar.style.width = '';
      const buttons = Array.from(toolbar.children) as HTMLElement[];
      const bounds = toolbar.getBoundingClientRect();
      const style = getComputedStyle(toolbar);
      const inset = parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth);
      const right = Math.max(...buttons.map(button => button.getBoundingClientRect().right));
      toolbar.style.width = `${Math.ceil(right - bounds.left + inset)}px`;
      const { offsetWidth: width, offsetHeight: height } = toolbar;
      const above = selected.rect.top - height - gap;
      const top = above >= edge ? above : selected.rect.bottom + gap;
      toolbar.style.left = `${Math.max(edge, Math.min(selected.center - width / 2, window.innerWidth - width - edge))}px`;
      toolbar.style.top = `${Math.max(edge, Math.min(top, window.innerHeight - height - edge))}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(toolbar);
    return () => observer.disconnect();
  }, [selected]);

  if (chat && chatEnabled) return <SelectionChatCard {...chat} model={model} onClose={() => setChat(null)} copyText={copyText} inSidebar />;
  if (search) return <ResultCard actionId="search" title={t('pageActions.toolbar.search')} text={search.text}
    vars={SEARCH_VARS} lines={search.lines} onClose={() => setSearch(null)} copyText={(value) => copyText(value)} inSidebar />;
  if (!selected) return null;
  const { text } = selected;
  const dismiss = () => {
    setSelected(null);
    window.getSelection()?.removeAllRanges();
  };
  const classes = 'cebian-toolbar-button';
  return (
    <div ref={toolbarRef} role="toolbar" aria-label={t('chat.selectionActions')} className="cebian-selection-toolbar z-40"
      onPointerUp={(event) => event.stopPropagation()} onMouseDown={(event) => event.preventDefault()}>
      <button type="button" className={classes} onClick={() => {
        dismiss();
        void copyText(text);
      }}><Copy />{t('chat.copyPlainText')}</button>
      <button type="button" className={classes} onClick={() => {
        try {
          const markdown = selectionToMarkdown(selected);
          dismiss();
          void copyText(markdown || text);
        } catch {
          toast.error(t('common.copyFailed'));
        }
      }}><Files />{t('chat.copySelectionMarkdown')}</button>
      <button type="button" className={classes} onClick={() => {
        if (onQuote(selectionToMarkdown(selected) || text)) dismiss();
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
    </div>
  );
}
