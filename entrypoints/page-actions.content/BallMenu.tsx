import { cloneElement, isValidElement, useEffect, useState, useRef, type ReactNode } from 'react';
import { BookOpen, Check, ChevronDown, ChevronRight, Languages, MoreHorizontal, Pause, Play, RotateCcw, Settings, Sparkles, X } from 'lucide-react';
import { BallIcon } from '@/components/common/BallIcon';
import { visibleActions, shortcutKey, type BallOptions, type Reading, type Shortcut } from '@/lib/page-actions/ball';
import { actionTitle, label as l } from '@/lib/page-actions/ball-labels';
import { pageInteractionSettings, resolvePageInteractionSettings } from '@/lib/persistence/storage';
import { snapshot } from './snapshot';
import { call, useReading } from './useReading';
import { learningLanguages, languageName } from '@/lib/page-actions/learning';
import { LearningCards } from './LearningCards';
import { TranslationChoice } from './TranslationChoice';
import { t } from '@/lib/i18n';
type Props = {
  b: BallOptions;
  side: 'left' | 'right';
  ratio: number;
  size: number;
  drag: boolean;
  url: string;
  children: ReactNode;
};
function LanguagePicker({ value, change }: { value: string; change: (lang: string) => void }) {
  const title = t('settings.pageInteraction.learning.lang');
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const close = () => {
    trigger.current?.focus({ preventScroll: true });
    list.current?.hidePopover();
  };
  function place() {
    const menu = list.current;
    if (!menu || !trigger.current || !menu.matches(':popover-open')) return;
    const r = trigger.current.getBoundingClientRect();
    const below = innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const up = above >= 160 || above > below;
    menu.style.maxHeight = Math.max(40, Math.min(160, up ? above : below)) + 'px';
    menu.style.left = Math.max(6, Math.min(innerWidth - menu.offsetWidth - 6, r.right - menu.offsetWidth)) + 'px';
    menu.style.top = (up ? r.top - menu.offsetHeight - 6 : r.bottom + 6) + 'px';
  }
  useEffect(() => {
    if (!expanded) return;
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [expanded]);
  return (
    <div className="cb-lang" onKeyDown={(e) => {
      if (expanded && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    }}>
      {title}
      <button type="button" className="cb-lang-trigger" ref={trigger} aria-haspopup="menu"
        aria-expanded={expanded} aria-label={title + ' ' + languageName(value)}
        popoverTarget="cb-learning-languages">
        {languageName(value)} <ChevronDown size={14} />
      </button>
      <div ref={list} id="cb-learning-languages" popover="auto" role="menu" aria-label={title} className="cb-lang-menu"
        onToggle={(e) => {
          const open = e.currentTarget.matches(':popover-open');
          setExpanded(open);
          if (open) {
            place();
            e.currentTarget.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
          }
        }}
        onKeyDown={(e) => {
          const items = Array.from(e.currentTarget.querySelectorAll('button'));
          const i = items.indexOf(e.target as HTMLButtonElement);
          const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: items.length - 1 }[e.key];
          if (next === undefined) return;
          e.preventDefault();
          e.stopPropagation();
          items[(next + items.length) % items.length].focus();
        }}>
        {learningLanguages.map(lang => (
          <button type="button" key={lang} role="menuitemradio" aria-checked={lang === value}
            tabIndex={lang === value ? 0 : -1} onMouseDown={(e) => e.preventDefault()} onClick={() => { close(); change(lang); }}>
            <Check size={15} aria-hidden="true" />
            {languageName(lang)}
          </button>
        ))}
      </div>
    </div>
  );
}

export function BallMenu({ b, side, ratio, size, drag, url, children }: Props) {
  const actions = visibleActions(b, url);
  const translation = actions.find((a) => a.id === 'translate');
  const [open, setOpen] = useState(false),
    [panel, setPanel] = useState('');
  const [height, setHeight] = useState(innerHeight),
    [full, setFull] = useState(!!document.fullscreenElement);
  const [hidden, hide] = useState(false);
  const {
    reader,
    mode,
    show,
    choose,
    progress: p,
    on,
    options,
    blocked,
    target,
    learning,
  } = useReading(b, url, !!translation && !hidden);
  const modelPicker = useRef<(button: HTMLButtonElement) => void>(null);
  const selectedMode = mode ?? b.reading;
  const [message, setMessage] = useState(''),
    [undo, setUndo] = useState('');
  function savePreference(field: 'reading' | 'wordLearning' | 'lang' | 'density', value: string | boolean | number) {
    void call({ op: 'readingPreference', field, value })
      .then(result => {
        if (!result?.saved) throw Error('failed');
      })
      .catch(() => setMessage(t('errors.pageActionSaveFailed')));
  }
  function selectReading(next: Reading) {
    savePreference('reading', next);
    show(next);
  }
  const [popup, setPopup] = useState(''),
    [result, setResult] = useState('');
  const port = useRef<chrome.runtime.Port | null>(null);
  const timer = useRef(0);
  const suppressed = hidden || (b.fullscreen && full);
  function close() {
    clearTimeout(timer.current);
    setPanel('');
    setOpen(false);
  }
  function enter() {
    clearTimeout(timer.current);
    if (!drag && !open) setTimer(() => setOpen(true), b.delay);
  }
  function setTimer(fn: () => void, delay: number) {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(fn, delay);
  }
  function dismiss() {
    const active = port.current;
    port.current = null;
    active?.disconnect();
    setPopup('');
    setResult('');
    setMessage('');
  }
  useEffect(() => {
    const resize = () => setHeight(innerHeight),
      fullscreen = () => setFull(!!document.fullscreenElement);
    window.addEventListener('resize', resize);
    document.addEventListener('fullscreenchange', fullscreen);
    return () => {
      window.removeEventListener('resize', resize);
      document.removeEventListener('fullscreenchange', fullscreen);
      clearTimeout(timer.current);
      port.current?.disconnect();
    };
  }, []);
  useEffect(() => {
    close();
    dismiss();
  }, [url]);
  useEffect(() => {
    if (suppressed || drag || !b.hover) close();
  }, [suppressed, drag, b.hover]);
  useEffect(() => {
    if (p?.error) setMessage(l(p.error === 'quota' ? 'quota' : 'unsupported'));
  }, [p?.error]);
  useEffect(() => {
    if (!message) return;
    const timeout = setTimeout(() => setMessage(''), undo ? 60000 : 6500);
    return () => clearTimeout(timeout);
  }, [message, undo]);
  async function run(a: Shortcut, token?: string) {
    close();
    try {
      if (a.id === 'translate') {
        show(mode ? null : b.reading);
        return;
      }
      if (a.id === 'tabs') {
        setMessage(l('group') + '…');
        setUndo('');
        const r = await call({ id: a.id, op: 'tabs', undo: token });
        setMessage(l(r.error ?? r.status));
        setUndo(r.undo ?? '');
        return;
      }
      const { text, long, empty } = reader.current
        ? reader.current.withoutTranslations(snapshot)
        : snapshot();
      if (empty) {
        setMessage(l('empty'));
        return;
      }
      if (long) setMessage(l('limit'));
      if (!a.popup) {
        const r = await call({
          id: a.id,
          op: 'panel',
          request: crypto.randomUUID(),
          title: document.title,
          text,
        });
        if (r.error) setMessage(l(r.error));
        return;
      }
      dismiss();
      setPopup(actionTitle(a));
      const channel = chrome.runtime.connect({ name: 'ball-result' });
      port.current = channel;
      channel.onMessage.addListener((m) => {
        if (port.current !== channel) return;
        if (m.delta) setResult((old) => old + m.delta);
        if (m.error) setResult(l(m.error));
        if (m.done || m.error) {
          port.current = null;
          channel.disconnect();
        }
      });
      channel.onDisconnect.addListener(() => {
        if (port.current === channel) {
          port.current = null;
          setResult(l('failed'));
        }
      });
      channel.postMessage({ id: a.id, text });
    } catch {
      setMessage(l('failed'));
    }
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!e.isTrusted) return;
      if (e.key === 'Escape' && (open || popup)) {
        close();
        dismiss();
        return;
      }
      if (e.defaultPrevented || e.isComposing || e.repeat || suppressed) return;
      if (
        e
          .composedPath()
          .some(
            (el) =>
              el instanceof HTMLElement &&
              (el.isContentEditable || el.matches('input,textarea,select,[role=textbox]')),
          )
      )
        return;
      const k = shortcutKey(e);
      if (!k) return;
      const a = actions.find((a) => a.key === k);
      if (a) {
        e.preventDefault();
        void run(a);
      } else if (translation && k === b.switchKey) {
        e.preventDefault();
        selectReading(selectedMode === 'both' ? 'only' : 'both');
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  async function hideBall(scope: string) {
    close();
    if (mode) show(null);
    if (scope === 'visit') {
      hide(true);
      return;
    }
    const s = resolvePageInteractionSettings(await pageInteractionSettings.getValue());
    if (scope === 'site')
      s.ballPages = {
        ...s.ballPages,
        exclude: [...new Set([...s.ballPages.exclude, '*://' + location.hostname + '/*'])],
      };
    else s.showFloatingBall = false;
    await pageInteractionSettings.setValue(s);
  }
  if (suppressed) return null;
  const center = Math.min(height - size / 2, Math.max(size / 2, height * ratio));
  const step = Math.max(46, size + 6),
    above = Math.max(0, Math.floor((center - 18) / step)),
    below = Math.max(0, Math.floor((height - center - 18) / step));
  const count = Math.min(6, actions.length, above + below);
  const first = Math.min(above, Math.max(count - below, Math.ceil(count / 2)));
  const inner = { [side]: size + 10 };
  const sheet = (y: number, h: number) => ({
    ...inner,
    top: Math.max(5, Math.min(y, height - h - 6)),
    maxHeight: height - 10,
  });
  const y = (i: number) => center + step * (i - first + (i >= first ? 1 : 0));
  const expanded = open && b.hover && !drag;
  const progress = p ? l('progress') + ' ' + p.done + '/' + p.total : '';
  const panelTop = translation ? Math.max(5, y(actions.indexOf(translation)) - 18) : 5;
  const percent = p ? (100 * p.done) / Math.max(1, p.total) : 0;
  const ring = p
    ? {
        outline: '2px solid transparent',
        background:
          'radial-gradient(closest-side,white 88%,transparent 90%),conic-gradient(#ec600e ' +
          percent +
          '%,#dedad7 0)',
      }
    : {};
  const settings = (translation = false) => {
    close();
    void call({ op: 'settings', translation });
  };
  return (
    <>
      {mode === 'only' && learning && (
        <LearningCards key={JSON.stringify([target, learning, url])} learning={learning} target={target} />
      )}
      <div
        onClickCapture={(e) => {
          if (!e.isTrusted) e.stopPropagation();
        }}
        className="cb-tools"
        onPointerEnter={enter}
        onPointerLeave={(e) => {
          if (!e.currentTarget.querySelector('.cb-picker:popover-open')) setTimer(close, 300);
        }}
        onFocus={() => {
          clearTimeout(timer.current);
          setOpen(true);
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setTimer(close, 300);
        }}
      >
        <div onPointerDown={close} onPointerEnter={() => setPanel('')}>
          {isValidElement<{ title: string }>(children) && progress
            ? cloneElement(children, { title: progress })
            : children}
        </div>
        {p && !expanded && (
          <div
            aria-hidden
            style={{
              position: 'fixed',
              [side]: 0,
              top: center - size / 2,
              width: size,
              height: size,
              borderRadius: '50%',
              ...ring,
              mask: 'radial-gradient(transparent 61%,black 62%)',
            }}
          />
        )}
        {open && !drag && (
          <>
            {!b.hover && mode && (
              <section style={sheet(center - 20, 55)}>
                <button
                  onClick={() => {
                    show(null);
                    close();
                  }}
                >
                  {l('source')}
                </button>
              </section>
            )}
            <button
              aria-label={l('settings')}
              style={{ position: 'fixed', [side]: size - 5, top: center - 9, width: 18, height: 18 }}
              onClick={() => setPanel('close')}
            >
              <X size={13} />
            </button>
            {panel === 'close' && (
              <section style={sheet(center - 50, 160)}>
                {(['visit', 'site', 'off'] as const).map((k) => (
                  <button key={k} onClick={() => void hideBall(k)}>
                    {l(k)}
                  </button>
                ))}
                <button onClick={() => settings()}>{l('settings')}</button>
              </section>
            )}
            {expanded &&
              actions.slice(0, count).map((a, i) => {
                const trans = a.id === 'translate',
                  name = trans && mode ? l('source') : actionTitle(a);
                const focus = () => setPanel(trans ? 'translate' : '');
                return (
                  <div
                    className="cb-item"
                    key={a.id}
                    style={{ [side]: Math.max(0, (size - 36) / 2), top: y(i) - 24 }}
                    onPointerEnter={focus}
                    onFocus={focus}
                  >
                    <button
                      style={{ width: 36, height: 36, ...(trans ? ring : {}) }}
                      aria-label={name}
                      aria-pressed={trans ? !!mode : undefined}
                      onClick={() => void run(a)}
                    >
                      <BallIcon action={a} />
                    </button>
                    {!trans && (
                      <section className="cb-tip" style={{ [side]: 44 }}>
                        {name}
                      </section>
                    )}
                  </div>
                );
              })}
            {expanded && actions.length > count && (
              <button
                aria-label={l('more')}
                style={{ position: 'fixed', [side]: size + 20, top: center - 15, width: 30, height: 30 }}
                onClick={() => setPanel('more')}
              >
                <MoreHorizontal size={17} />
              </button>
            )}
            {panel === 'more' && (
              <section style={{ ...sheet(center, 260), [side]: size + 54 }}>
                {actions.slice(count).map((a) => (
                  <button
                    key={a.id}
                    onClick={() => (a.id === 'translate' ? setPanel('translate') : void run(a))}
                  >
                    <BallIcon action={a} />
                    {actionTitle(a)}
                  </button>
                ))}
              </section>
            )}
            {panel === 'translate' && translation && (
              <section
                className="cb-translate"
                aria-label={actionTitle(translation)}
                style={{
                  ...inner,
                  top: panelTop,
                  transform: `translateY(min(0px, calc(100vh - 100% - ${panelTop + 5}px)))`,
                }}
              >
                <div className="cb-translation-status">
                  <Languages size={17} />
                  <strong>
                    {!p ? actionTitle(translation) : p.paused ? l('translationPaused')
                      : p.done < p.total - p.failed ? l('translating') : l('progress')}
                  </strong>
                  {p && <span>{p.done} / {p.total}</span>}
                </div>
                {p && (
                  <div className="cb-progress" role="progressbar" aria-label={l('progress')}
                    aria-valuenow={p.done} aria-valuemax={Math.max(1, p.total)}>
                    <div style={{ width: percent + '%' }} />
                  </div>
                )}
                {p?.error && <p role="alert">{l(p.error === 'quota' ? 'quota' : 'unsupported')}</p>}
                <div className="cb-modes">
                  {(['both', 'only'] as const).map((m) => (
                    <button key={m} aria-pressed={selectedMode === m} onClick={() => selectReading(m)}>
                      {l(m)}
                    </button>
                  ))}
                </div>
                <TranslationChoice ball={b} side={side} choose={choose} modelPicker={modelPicker} />
                {selectedMode === 'only' && (
                  <div className="cb-learning">
                    <label>
                      <BookOpen size={16} />
                      {l('wordLearning')}
                      <input
                        type="checkbox"
                        role="switch"
                        checked={on}
                        onChange={(e) => savePreference('wordLearning', e.target.checked)}
                      />
                    </label>
                    {on && (
                      <>
                        <div className="cb-learning-fields">
                          <LanguagePicker value={options.lang} change={(lang) => savePreference('lang', lang)} />
                          <label>
                            {t('settings.pageInteraction.learning.density')}
                            <span className="cb-ratio">
                              <input
                                type="range"
                                min="0"
                                max="100"
                                step="1"
                                value={options.density}
                                aria-valuetext={options.density + '%'}
                                style={{ background: `linear-gradient(to right, var(--cb-accent) ${options.density}%, var(--cb-track) 0)` }}
                                onChange={(e) => savePreference('density', e.target.valueAsNumber)}
                              />
                              <span className="cb-percent">{options.density}%</span>
                            </span>
                          </label>
                        </div>
                        {blocked === 'same' && <p role="alert">{t('settings.pageInteraction.learning.same')}</p>}
                        {blocked === 'model' && (
                          <button className="cb-learning-hint" onClick={(event) => {
                            if (options.model === 'follow') modelPicker.current?.(event.currentTarget);
                            else settings(true);
                          }}>
                            <Sparkles size={14} />
                            {options.model === 'follow'
                              ? t('settings.pageInteraction.learning.pickModelHint')
                              : t('settings.pageInteraction.learning.configureModelHint')}
                            <ChevronRight size={13} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
                {!!p?.failed && (
                  <button className="cb-retry" onClick={() => reader.current?.retry()}>
                    <RotateCcw size={15} /> {l('retry')} ({p.failed})
                  </button>
                )}
                <div className="cb-translation-tools">
                  {p && (
                    <>
                      <button onClick={() => reader.current?.pause(!p.paused)}>
                        {p.paused ? <Play size={15} /> : <Pause size={15} />}
                        {l(p.paused ? 'resume' : 'pause')}
                      </button>
                      <button onClick={() => { show(null); close(); }}>
                        <RotateCcw size={15} />
                        {l('source')}
                      </button>
                    </>
                  )}
                  <button aria-label={l('settings')} title={l('settings')} onClick={() => settings(true)}>
                    <Settings size={16} />
                    {!p && l('settings')}
                  </button>
                </div>
              </section>
            )}
          </>
        )}
        {(message || popup) && (
          <section
            style={{ ...sheet(center - 100, 300), width: popup ? 330 : 245, maxHeight: '55vh' }}
            onPointerEnter={close}
          >
            <header>
              {popup || message}
              <button aria-label="Close" onClick={dismiss}>
                <X size={15} />
              </button>
            </header>
            {popup && <p>{result || '…'}</p>}
            {message && undo && (
              <button
                onClick={() =>
                  void run(
                    actions.find((a) => a.id === 'tabs')!,
                    undo,
                  )
                }
              >
                {l('undo')}
              </button>
            )}
          </section>
        )}
      </div>
    </>
  );
}
