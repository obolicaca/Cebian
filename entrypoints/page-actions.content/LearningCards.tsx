import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Pin, X, Volume2, MessageCircle, BookOpen, ArrowLeftRight, ChevronUp, CircleStop } from 'lucide-react';
import { getUiLanguage, t } from '@/lib/i18n';
import { quotePageSelection } from '@/lib/page-actions/channel';
import { wordData } from '@/lib/page-actions/reader';
import type { Learning } from '@/lib/page-actions/learning';
import type { ThemePreset } from '@/lib/persistence/storage';
import { call } from './useReading';

type Props = { learning: Learning; target: string };
const marker = '[data-cebian-word]';
function findWord(el: EventTarget | null) {
  const word = el instanceof Element ? el.closest<HTMLElement>(marker) : null;
  return word && wordData.has(word) ? word : null;
}

function partOfSpeech(pos: string) {
  switch (pos.toLowerCase().trim().replace(/\.$/, '')) {
    case 'v': case 'verb': return t('settings.pageInteraction.ball.verb');
    case 'n': case 'noun': return t('settings.pageInteraction.ball.noun');
    case 'adj': case 'adjective': return t('settings.pageInteraction.ball.adjective');
    case 'adv': case 'adverb': return t('settings.pageInteraction.ball.adverb');
    case 'prep': case 'preposition': return t('settings.pageInteraction.ball.preposition');
    case 'phrase': return t('settings.pageInteraction.ball.phrasePos');
    default: return pos;
  }
}

function displayName(lang: string) {
  const code = lang.split('-')[0];
  if (code === 'en') return t('settings.pageInteraction.ball.englishWord');
  if (code === 'ja') return t('settings.pageInteraction.ball.japaneseWord');
  return new Intl.DisplayNames([getUiLanguage()], { type: 'language' }).of(code) ?? code;
}

function speak(
  word: string,
  learning: Learning,
  failed: () => void,
  onStart?: (voice: SpeechSynthesisUtterance) => void,
  onDone?: (voice: SpeechSynthesisUtterance) => void,
) {
  if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) return failed();
  window.speechSynthesis.cancel();
  const voice = new SpeechSynthesisUtterance(word);
  voice.lang = new Intl.Locale(learning.lang).maximize().baseName;
  voice.rate = learning.speed;
  voice.onend = () => onDone?.(voice);
  voice.onerror = (e) => {
    onDone?.(voice);
    if (!['canceled', 'interrupted'].includes(e.error)) failed();
  };
  onStart?.(voice);
  speechSynthesis.speak(voice);
}

function positionCard(el: HTMLElement, left: number, top: number) {
  el.style.left = Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, left)) + 'px';
  el.style.top = Math.max(8, Math.min(innerHeight - el.offsetHeight - 8, top)) + 'px';
}

export function LearningCards({ learning, target, dark, preset }: Props & { dark: boolean; preset: ThemePreset }) {
  const [anchor, setAnchor] = useState<HTMLElement>();
  const [showingMeaning, setShowingMeaning] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [audioError, setAudioError] = useState(false);
  const card = useRef<HTMLElement>(null);
  const toggle = useRef<(word: HTMLElement) => void>(() => {});
  const fixed = useRef(false);
  const detached = useRef(false);
  const drag = useRef<{ id: number; dx: number; dy: number } | null>(null);
  const dismissCard = useRef<() => void>(() => {});
  const activeVoice = useRef<SpeechSynthesisUtterance | null>(null);
  const playWord = (word: string) => {
    speak(
      word,
      learning,
      () => setAudioError(true),
      (voice) => { activeVoice.current = voice; },
      (voice) => { if (activeVoice.current === voice) activeVoice.current = null; },
    );
  };
  const stopSpeech = () => {
    if (!activeVoice.current) return;
    activeVoice.current = null;
    window.speechSynthesis?.cancel();
  };
  function pin(value: boolean) {
    fixed.current = value;
    if (value && card.current) detached.current = true;
    setPinned(value);
  }
  function close() {
    drag.current = null;
    detached.current = false;
    pin(false);
    setAnchor(undefined);
  }
  useEffect(() => {
    let openTimer = 0,
      closeTimer = 0,
      clickTimer = 0,
      alt = false;
    const flipped = new WeakSet<HTMLElement>();
    const originals = new WeakMap<HTMLElement, ChildNode[]>();
    const restore = (word: HTMLElement) => {
      const nodes = originals.get(word);
      if (!nodes) return;
      word.replaceChildren(...nodes);
      originals.delete(word);
    };
    const render = (word: HTMLElement) => {
      const entry = wordData.get(word);
      if (!entry) return;
      if (!alt && !flipped.has(word)) return restore(word);
      if (originals.has(word)) return;
      originals.set(word, Array.from(word.childNodes));
      word.textContent = entry.text;
    };
    const renderAll = () => document.querySelectorAll<HTMLElement>(marker).forEach(render);
    const observe = new MutationObserver(() => {
      if (alt) renderAll();
      if (!fixed.current && anchorRef.current && !anchorRef.current.isConnected) dismiss();
    });
    const anchorRef: { current?: HTMLElement } = {};
    const syncObserve = () => {
      observe.disconnect();
      if (alt || anchorRef.current) observe.observe(document.body, { childList: true, subtree: true });
    };
    const clear = () => {
      clearTimeout(openTimer);
      clearTimeout(closeTimer);
    };
    function dismiss() {
      clear();
      clearTimeout(clickTimer);
      stopSpeech();
      anchorRef.current = undefined;
      syncObserve();
      close();
    }
    dismissCard.current = dismiss;
    function open(word: HTMLElement, sticky: boolean) {
      clear();
      if (!word.isConnected) return;
      if (anchorRef.current !== word) {
        detached.current = false;
        setAudioError(false);
        if (!sticky && learning.auto) {
          playWord(wordData.get(word)!.word);
        }
      }
      anchorRef.current = word;
      syncObserve();
      setShowingMeaning(flipped.has(word));
      setAnchor(word);
      pin(sticky && learning.trigger === 'pin');
    }
    toggle.current = (word) => {
      if (!word.isConnected) return;
      if (flipped.has(word)) flipped.delete(word);
      else flipped.add(word);
      if (anchorRef.current === word) setShowingMeaning(flipped.has(word));
      render(word);
    };
    const inCard = (e: Event) => !!card.current && e.composedPath().includes(card.current);
    const over = (e: PointerEvent) => {
      if (!e.isTrusted) return;
      if (inCard(e)) {
        clear();
        return;
      }
      const word = findWord(e.target);
      if (!word || fixed.current || learning.trigger === 'click' || e.pointerType === 'touch') return;
      clear();
      openTimer = window.setTimeout(() => open(word, false), learning.delay);
    };
    const out = (e: PointerEvent) => {
      if (fixed.current || drag.current || learning.trigger === 'click' || (!inCard(e) && !findWord(e.target))) return;
      clear();
      closeTimer = window.setTimeout(() => { if (!fixed.current && !drag.current) dismiss(); }, 260);
    };
    const click = (e: MouseEvent) => {
      if (!e.isTrusted || inCard(e)) return;
      const word = findWord(e.target);
      if (!word) {
        if (!fixed.current) dismiss();
        return;
      }
      clear();
      clearTimeout(clickTimer);
      if (e.detail > 1) return;
      if (learning.trigger === 'hover' && (e as PointerEvent).pointerType === 'mouse') return;
      clickTimer = window.setTimeout(() => open(word, true), 240);
    };
    const twice = (e: MouseEvent) => {
      const word = findWord(e.target);
      if (!word || !e.isTrusted) return;
      if (!fixed.current) dismiss();
      toggle.current(word);
      window.getSelection()?.removeAllRanges();
    };
    const release = () => {
      if (!alt) return;
      alt = false;
      syncObserve();
      renderAll();
    };
    const key = (e: KeyboardEvent) => {
      if (!e.isTrusted || e.defaultPrevented || e.isComposing) return;
      if (e.key === 'Escape' && anchorRef.current) {
        const origin = anchorRef.current;
        dismiss();
        origin?.focus({ preventScroll: true });
        return;
      }
      if (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable]')) return;
      if (e.key === 'Alt' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        alt = true;
        renderAll();
        syncObserve();
      } else if (e.altKey) release();
      const word = findWord(e.target);
      if (word && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        open(word, true);
        requestAnimationFrame(() => card.current?.querySelector('button')?.focus());
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === 'Alt') release();
    };
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerout', out);
    document.addEventListener('click', click);
    document.addEventListener('dblclick', twice);
    document.addEventListener('keydown', key);
    window.addEventListener('keyup', up);
    window.addEventListener('blur', release);
    return () => {
      release();
      dismiss();
      document.querySelectorAll<HTMLElement>(marker).forEach(restore);
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointerout', out);
      document.removeEventListener('click', click);
      document.removeEventListener('dblclick', twice);
      document.removeEventListener('keydown', key);
      window.removeEventListener('keyup', up);
      window.removeEventListener('blur', release);
    };
  }, [learning.trigger, learning.delay, learning.auto, learning.speed, learning.lang]);

  useLayoutEffect(() => {
    const el = card.current;
    if (!anchor || !el) return;
    const place = () => {
      if (detached.current) {
        const rect = el.getBoundingClientRect();
        positionCard(el, rect.left, rect.top);
        return;
      }
      if (!anchor.isConnected) {
        dismissCard.current();
        return;
      }
      const r = anchor.getBoundingClientRect();
      const h = el.offsetHeight;
      positionCard(el, r.left, r.bottom + 8 + h > innerHeight && r.top > h ? r.top - h - 8 : r.bottom + 8);
      if (fixed.current) detached.current = true;
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    ro.observe(anchor);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      ro.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [anchor]);
  const item = anchor && wordData.get(anchor);
  if (!item || !anchor) return null;
  return (
    <div className="cb-tools" data-theme={dark ? 'dark' : 'light'} data-theme-preset={preset}>
      <section
        ref={card}
        className="cb-word-card"
        role="dialog"
        aria-label={item.word}
        onClickCapture={(e) => {
          if (!e.isTrusted) e.stopPropagation();
        }}
        onPointerDown={(e) => {
          const target = e.target as Element;
          if (e.button !== 0 || !e.isPrimary || target.closest('button')) return;
          // The card itself receives events in the padding around all four edges.
          if (target !== e.currentTarget && !target.closest('header')) return;
          const rect = e.currentTarget.getBoundingClientRect();
          if (e.clientX - rect.left >= e.currentTarget.clientWidth) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { id: e.pointerId, dx: e.clientX - rect.left, dy: e.clientY - rect.top };
        }}
        onPointerMove={(e) => {
          const start = drag.current;
          if (!start || start.id !== e.pointerId || !card.current) return;
          detached.current = true;
          positionCard(card.current, e.clientX - start.dx, e.clientY - start.dy);
        }}
        onLostPointerCapture={(e) => {
          if (drag.current?.id === e.pointerId) drag.current = null;
        }}
      >
        <header>
          <strong>{item.word}</strong>
          <button
            aria-label={t('settings.pageInteraction.ball.pronounceWord')}
            onClick={() => {
              setAudioError(false);
              playWord(item.word);
            }}
          >
            <Volume2 size={16} />
          </button>
          <button
            aria-label={pinned ? t('settings.pageInteraction.ball.unpinWord') : t('settings.pageInteraction.ball.pinWord')}
            aria-pressed={pinned}
            onClick={() => pin(!pinned)}
          >
            <Pin size={15} />
          </button>
          <button
            aria-label={t('settings.pageInteraction.ball.closeWord')}
            onClick={() => dismissCard.current()}
          >
            <X size={16} />
          </button>
        </header>
        {audioError && <p role="status">{t('settings.pageInteraction.ball.speechError')}</p>}
        {(item.lemma !== item.word || item.ipa) && (
          <p className="cb-phonetic">{[item.lemma !== item.word && item.lemma, item.ipa].filter(Boolean).join(' · ')}</p>
        )}
        <p className="cb-definition">
          {item.pos && <small>{partOfSpeech(item.pos)}</small>}
          {item.meaning}
        </p>
        <WordActions
          key={JSON.stringify([item.word, item.sentence])}
          word={item.word}
          sentence={item.sentence}
          target={target}
          learning={learning}
          showingMeaning={showingMeaning}
          flip={() => toggle.current(anchor)}
          pin={() => pin(true)}
        />
      </section>
    </div>
  );
}

function WordActions({
  word,
  sentence,
  target,
  learning,
  showingMeaning,
  flip,
  pin,
}: Props & {
  word: string;
  sentence: string;
  showingMeaning: boolean;
  flip: () => void;
  pin: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const request = useRef('');
  function cancel() {
    if (request.current) void call({ op: 'cancelExplain', request: request.current }).catch(() => {});
    request.current = '';
  }
  useEffect(() => cancel, []);
  async function explain() {
    pin();
    setError('');
    if (detail) {
      setExpanded(!expanded);
      return;
    }
    if (pending) {
      cancel();
      setPending(false);
      return;
    }
    const id = crypto.randomUUID();
    request.current = id;
    setPending(true);
    const res = await call({ op: 'explain', word, sentence, target, learning, request: id }).catch(
      () => null,
    );
    if (request.current !== id) return;
    request.current = '';
    setPending(false);
    if (res?.value) {
      setDetail(res.value);
      setExpanded(true);
    } else
      setError(
        res?.error === 'quota'
          ? t('settings.pageInteraction.ball.quota')
          : t('settings.pageInteraction.ball.failed'),
      );
  }
  async function ask() {
    pin();
    const language = new Intl.DisplayNames([target], { type: 'language' }).of(target) ?? target;
    const prompt = t('settings.pageInteraction.ball.wordPrompt', [word, language]);
    if (!(await quotePageSelection(prompt + '\n' + sentence, crypto.randomUUID(), true)))
      setError(t('settings.pageInteraction.ball.failed'));
  }
  return (
    <>
      {error && <p role="alert">{error}</p>}
      <div className="cb-word-actions">
        <button aria-expanded={expanded} onClick={explain}>
          {pending ? <CircleStop size={14} /> : expanded ? <ChevronUp size={14} /> : <BookOpen size={14} />}
          {pending
            ? t('settings.pageInteraction.ball.cancelWord')
            : expanded
              ? t('settings.pageInteraction.ball.hideUsage')
              : t('settings.pageInteraction.ball.wordDetail')}
        </button>
        <button onClick={flip}>
          <ArrowLeftRight size={14} />
          {t('settings.pageInteraction.ball.toggleMeaning', [displayName(showingMeaning ? learning.lang : target)])}
        </button>
        <button onClick={ask}>
          <MessageCircle size={14} />
          {t('settings.pageInteraction.ball.askWord')}
        </button>
      </div>
      {expanded && <p className="cb-explanation">{detail}</p>}
    </>
  );
}
