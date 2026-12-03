import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Bookmark } from 'lucide-react';
import { useVisibleTurns } from '@/components/chat/useVisibleTurns';
import '@/components/chat/TurnNavigation.css';
import { t } from '@/lib/i18n';

import type { ConversationTurn } from '@/lib/agent/conversation-turns';

interface TurnNavigationProps {
  turns: ConversationTurn[];
  viewport: HTMLElement | null;
  bookmarks: ReadonlySet<string>;
  setBookmarked: (entryId: string, value: boolean) => Promise<void>;
  onNavigate: (top: number) => void;
}

function outputKind(kind: ConversationTurn['outputs'][number]['kind']): string {
  switch (kind) {
    case 'file': return t('chat.turnNavigation.file');
    case 'image': return t('chat.turnNavigation.image');
  }
}

function Rail({ turns, viewport, bookmarks, setBookmarked, onNavigate }: TurnNavigationProps) {
  const visible = useVisibleTurns(viewport);
  const nav = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLElement>(null);
  const previewId = useId();
  const [open, setOpen] = useState<number | null>(null);
  const [tabStop, setTabStop] = useState(turns[0].startIndex);
  const [failed, setFailed] = useState<{ entryId: string; value: boolean }>();
  const [pending, setPending] = useState<string>();
  const index = turns.findIndex(turn => turn.startIndex === open);
  const turn = turns[index];
  const marked = !!turn?.entryId && bookmarks.has(turn.entryId);
  const stop = turns.some(item => item.startIndex === tabStop) ? tabStop : turns[0].startIndex;

  useEffect(() => {
    if (failed && bookmarks.has(failed.entryId) === failed.value) setFailed(undefined);
  }, [bookmarks, failed]);

  useLayoutEffect(() => {
    const preview = card.current;
    const rail = list.current;
    const wrapper = nav.current?.parentElement;
    const anchor = rail?.children[index];
    if (!preview || !rail || !wrapper || !anchor) return;
    function position() {
      if (!preview || !wrapper || !anchor) return;
      const bounds = wrapper.getBoundingClientRect();
      const tick = anchor.getBoundingClientRect();
      const desired = tick.top - bounds.top + (tick.height - preview.offsetHeight) / 2;
      preview.style.top = Math.max(0, Math.min(desired, wrapper.clientHeight - preview.offsetHeight)) + 'px';
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(wrapper);
    observer.observe(preview);
    rail.addEventListener('scroll', position, { passive: true });
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !nav.current?.contains(event.target)) setOpen(null);
    }
    document.addEventListener('pointerdown', outside, true);
    return () => {
      observer.disconnect();
      rail.removeEventListener('scroll', position);
      document.removeEventListener('pointerdown', outside, true);
    };
  }, [index]);

  function focusTurn(i: number) {
    const button = list.current?.children[i] as HTMLButtonElement | undefined;
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant', container: 'nearest' } as ScrollIntoViewOptions);
    setOpen(turns[i].startIndex);
  }

  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape' && turn) {
      event.preventDefault();
      event.stopPropagation();
      focusTurn(index);
      setOpen(null);
      return;
    }
    if (card.current?.contains(event.target as Node)) return;
    const current = Array.prototype.indexOf.call(list.current?.children, event.target);
    if (current < 0) return;
    const destination = { ArrowDown: Math.min(current + 1, turns.length - 1),
      ArrowUp: Math.max(current - 1, 0), Home: 0, End: turns.length - 1 }[event.key];
    if (destination !== undefined) {
      event.preventDefault();
      focusTurn(destination);
    }
  }

  function jump(start: number) {
    const anchor = viewport?.querySelector<HTMLElement>(`[data-turn-start="${start}"]`);
    if (!anchor || !viewport) return;
    const top = viewport.scrollTop + anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top - viewport.clientTop;
    onNavigate(top);
  }

  async function toggleBookmark() {
    const id = turn?.entryId;
    if (!id || pending) return;
    setPending(id);
    setFailed(undefined);
    const value = !marked;
    try {
      await setBookmarked(id, value);
    } catch {
      setFailed({ entryId: id, value });
    } finally {
      setPending(undefined);
    }
  }

  return <nav className="turn-navigation" ref={nav} aria-label={t('chat.turnNavigation.label')}
    onKeyDown={keyDown}
    onPointerLeave={event => {
      if (event.pointerType === 'mouse' && !card.current?.contains(document.activeElement)) setOpen(null);
    }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(null); }}>
    <div className="turn-navigation-list" ref={list}>
      {turns.map((item, i) => {
        const bookmarked = !!item.entryId && bookmarks.has(item.entryId);
        const name = t('chat.turnNavigation.turn', [String(i + 1), item.question || t('chat.turnNavigation.question')]);
        return <button type="button" key={item.startIndex} tabIndex={stop === item.startIndex ? 0 : -1}
          aria-label={bookmarked ? name + ' · ' + t('chat.turnNavigation.bookmarked') : name}
          aria-expanded={open === item.startIndex} aria-controls={open === item.startIndex ? previewId : undefined}
          data-visible={visible.has(String(item.startIndex))} data-bookmarked={bookmarked}
          data-distance={index < 0 ? undefined : Math.abs(index - i)}
          onPointerEnter={event => { if (event.pointerType !== 'touch') setOpen(item.startIndex); }}
          onFocus={() => { setTabStop(item.startIndex); setOpen(item.startIndex); }}
          onClick={() => { setOpen(item.startIndex); jump(item.startIndex); }}>
          <span className="turn-navigation-tick" aria-hidden="true" />
          {bookmarked && <span className="turn-navigation-mark" aria-hidden="true" />}
        </button>;
      })}
    </div>
    {turn && <section id={previewId} className="turn-navigation-preview" ref={card}
      aria-label={t('chat.turnNavigation.turn', [String(index + 1), turn.question || t('chat.turnNavigation.question')])}>
      <div className="turn-navigation-heading">
        <strong>{turn.question || t('chat.turnNavigation.question')}</strong>
        <button type="button" aria-label={t('chat.turnNavigation.bookmark')} title={t('chat.turnNavigation.bookmark')}
          aria-pressed={marked} disabled={!turn.entryId} aria-disabled={!turn.entryId || !!pending}
          onClick={toggleBookmark}><Bookmark size={15} fill={marked ? 'currentColor' : 'none'} /></button>
      </div>
      <p>{turn.answer || t('chat.turnNavigation.waiting')}</p>
      {!!turn.outputs.length && <div className="turn-navigation-outputs">
        {turn.outputs.slice(0, 2).map((output, i) => <span key={i} title={output.label}>
          <b>{outputKind(output.kind)}</b> {output.label}
        </span>)}
        {turn.outputs.length > 2 && <small>+{turn.outputs.length - 2}</small>}
      </div>}
      {failed && failed.entryId === turn.entryId && failed.value !== marked &&
        <small role="alert">{t('chat.turnNavigation.failed')}</small>}
    </section>}
  </nav>;
}

function TurnNavigation(props: TurnNavigationProps) {
  return props.turns.length >= 4 ? <Rail {...props} /> : null;
}

export { TurnNavigation };
