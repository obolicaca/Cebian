import { history, historyKeymap, defaultKeymap, insertNewline } from '@codemirror/commands';
import { EditorState, Prec, StateField, Transaction, type ChangeSpec } from '@codemirror/state';
import { Decoration, EditorView, keymap, WidgetType, type DecorationSet } from '@codemirror/view';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { stripSkillTokens } from '@/lib/ai-config/skill-tokens';
import type { ComposerDisplay, MessageEdit } from '@/lib/agent/composer-display';
import { t } from '@/lib/i18n';
import { composerKeydown } from './composer-keyboard';

const PILL_PLACEHOLDER = '\uFFFC';

interface SentMessagePill {
  display: string;
  node: ReactNode;
  request?: string;
  reference?: Pick<ComposerDisplay['references'][number], 'kind' | 'name'>;
}

class SentMessagePillWidget extends WidgetType {
  constructor(readonly pill: SentMessagePill, readonly element: HTMLSpanElement) {
    super();
  }

  toDOM() { return this.element; }
}

function SentMessageEditor({ parts, attachments, onCancel, onSend }: {
  parts: readonly (string | SentMessagePill)[];
  attachments: ComposerDisplay['attachments'];
  onCancel: () => void;
  onSend: (edit: MessageEdit) => void;
}) {
  const editor = useRef<HTMLDivElement>(null);
  const handlers = useRef({ onCancel, onSend });
  handlers.current = { onCancel, onSend };
  const [draft, setDraft] = useState<MessageEdit>();
  const [initial] = useState(() => {
    let doc = '';
    const pills = [];
    for (const part of parts) {
      if (typeof part === 'string') {
        doc += part.replace(/\r\n?/g, '\n');
        continue;
      }
      const element = document.createElement('span');
      const widget = new SentMessagePillWidget(part, element);
      pills.push({ widget, position: doc.length });
      doc += PILL_PLACEHOLDER;
    }
    return { doc, pills, attachments };
  });

  useEffect(() => {
    const parent = editor.current;
    if (!parent) return;
    const decorations = StateField.define<DecorationSet>({
      create: () => Decoration.set(initial.pills.map(({ widget, position }) =>
        Decoration.replace({ widget }).range(position, position + 1))),
      update: (pills, transaction) => pills.map(transaction.changes),
      provide: field => [
        EditorView.decorations.from(field),
        EditorView.atomicRanges.of(view => view.state.field(field)),
      ],
    });

    const initialText = initial.doc.trim();
    const hasChanges = (state: EditorState) => state.doc.toString().trim() !== initialText;

    function readEdit(state: EditorState): MessageEdit | undefined {
      if (!hasChanges(state)) return;
      let display = '';
      let request = '';
      let cursor = 0;
      const references: ComposerDisplay['references'] = [];
      const displayOnly: { from: number; to: number }[] = [];
      const appendText = (to: number) => {
        const text = state.sliceDoc(cursor, to);
        display += text;
        request += text;
      };
      for (let range = state.field(decorations).iter(); range.value; range.next()) {
        const { pill } = range.value.spec.widget as SentMessagePillWidget;
        appendText(range.from);
        const from = display.length;
        display += pill.display;
        if (pill.reference) references.push({ ...pill.reference, from, to: display.length });
        if (pill.request === undefined) displayOnly.push({ from: request.length, to: request.length + pill.display.length });
        request += pill.request ?? pill.display;
        cursor = range.to;
      }
      appendText(state.doc.length);
      const text = stripSkillTokens(request, displayOnly).trim();
      if (!text) return;
      return {
        text,
        composerDisplay: initial.pills.length ? { text: display, references, attachments: initial.attachments } : undefined,
      };
    }

    const { keydown, listen } = composerKeydown((event, view) => {
      if (event.key === 'Escape') {
        handlers.current.onCancel();
        return true;
      }
      if (event.key !== 'Enter') return false;
      if (event.shiftKey) return insertNewline(view);
      const edit = readEdit(view.state);
      if (edit) handlers.current.onSend(edit);
      else if (!hasChanges(view.state)) handlers.current.onCancel();
      return true;
    });
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: initial.doc,
        extensions: [
          decorations,
          history(),
          keymap.of([...defaultKeymap.filter(({ key }) => key !== 'Enter'), ...historyKeymap]),
          // 跨胶囊删除或替换选区时，只移除选中的正文。
          EditorState.transactionFilter.of(transaction => {
            if (!transaction.docChanged) return transaction;
            const pills = transaction.startState.field(decorations);
            const changes: ChangeSpec[] = [];
            let protectedSelection = false;
            let caret = 0;
            transaction.changes.iterChanges((from, to, _fromAfter, _toAfter, insert) => {
              let cursor = from;
              let first = true;
              pills.between(from, to, (pillFrom, pillTo) => {
                if (pillFrom >= to || pillTo <= from) return;
                protectedSelection = true;
                changes.push({ from: cursor, to: pillFrom, insert: first ? insert : undefined });
                first = false;
                cursor = pillTo;
              });
              changes.push({ from: cursor, to, insert: first ? insert : undefined });
              caret = from;
            });
            if (!protectedSelection) return transaction;
            const kept = transaction.startState.changes(changes);
            return {
              changes: kept,
              selection: { anchor: kept.mapPos(caret, 1) },
              annotations: Transaction.userEvent.of(transaction.annotation(Transaction.userEvent) ?? ''),
              scrollIntoView: transaction.scrollIntoView,
            };
          }),
          EditorView.lineWrapping,
          EditorView.clipboardOutputFilter.of(text => text.replaceAll(PILL_PLACEHOLDER, '')),
          EditorView.contentAttributes.of({ role: 'textbox', 'aria-multiline': 'true', 'aria-label': t('common.edit') }),
          EditorView.theme({
            '&.cm-focused': { outline: 'none' },
            '.cm-scroller': { fontFamily: 'inherit', maxHeight: '13rem', minHeight: '3.25rem', overflowY: 'auto' },
            '.cm-content': { padding: '0.25rem 0.5rem', fontFamily: 'inherit' },
            '.cm-cursor': { borderLeftColor: 'var(--color-foreground)' },
            '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
              backgroundColor: 'color-mix(in srgb, var(--color-foreground) 22%, transparent)',
            },
            '.cm-line': { padding: '0' },
          }),
          Prec.highest(EditorView.domEventHandlers({ keydown })),
          EditorView.updateListener.of(({ docChanged, state }) => {
            if (docChanged) setDraft(readEdit(state));
          }),
        ],
      }),
    });
    const unlisten = listen(view);
    view.focus();
    return () => {
      unlisten?.();
      view.destroy();
    };
  }, [initial]);

  return (
    <div className="bg-card border border-border rounded-2xl p-2 flex flex-col gap-2">
      <div ref={editor} className="chat-text-body chat-font leading-relaxed" />
      {initial.pills.map(({ widget, position }) => createPortal(widget.pill.node, widget.element, position.toString()))}
      <div className="flex items-center justify-end gap-2 px-1">
        <span className="text-[0.7rem] text-muted-foreground mr-auto">{t('chat.message.editHint')}</span>
        <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={onCancel}>{t('common.cancel')}</Button>
        <Button size="sm" className="h-6 px-2 text-xs" disabled={!draft} onClick={() => { if (draft) onSend(draft); }}>
          {t('common.send')}
        </Button>
      </div>
    </div>
  );
}

export { SentMessageEditor, type SentMessagePill };
