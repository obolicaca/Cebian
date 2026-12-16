import { cloneElement, isValidElement, useEffect, useState, useRef, type CSSProperties, type ReactNode } from 'react';
import { BookOpen, ChevronRight, Languages, MoreHorizontal, Pause, Play, RotateCcw, Settings, Sparkles, X } from 'lucide-react';
import { TranslationDirection } from '@/components/common/TranslationDirection';
import { supportsDirection } from '@/lib/page-actions/ball';
import { BallIcon } from '@/components/common/BallIcon';
import { isCustom, visibleActions, shortcutKey, type BallOptions, type Reading, type Shortcut } from '@/lib/page-actions/ball';
import { actionTitle, label as l } from '@/lib/page-actions/ball-labels';
import { validatePagePattern } from '@/lib/page-actions/match';
import { pageInteractionSettings, resolvePageInteractionSettings, type ThemePreset } from '@/lib/persistence/storage';
import { snapshot } from './snapshot';
import { call, useReading } from './useReading';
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
  dark: boolean;
  preset: ThemePreset;
  children: ReactNode;
};
const viewportHeight = () =>
  (document.compatMode === 'BackCompat'
    ? document.body?.clientHeight
    : document.documentElement?.clientHeight) || innerHeight;
export function BallMenu({ b, side, ratio, size, drag, url, dark, preset, children }: Props) {
  const actions = visibleActions(b, url);
  const translation = actions.find((a) => a.id === 'translate');
  const [open, setOpen] = useState(false),
    [panel, setPanel] = useState('');
  const [height, setHeight] = useState(viewportHeight),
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
  const [preferredReading, setPreferredReading] = useState<Reading>(b.reading);
  const latestReading = useRef<Reading>(b.reading);
  latestReading.current = b.reading;
  const readingSaveSeq = useRef(0);
  useEffect(() => {
    setPreferredReading(b.reading);
  }, [b.reading]);
  const selectedMode = mode ?? preferredReading;
  const [message, setMessage] = useState(''),
    [undo, setUndo] = useState('');
  function savePreference(field: 'sourceLanguage' | 'language' | 'reading' | 'wordLearning' | 'density', value: string | boolean | number) {
    const seq = field === 'reading' ? ++readingSaveSeq.current : 0;
    void call({ op: 'readingPreference', field, value })
      .then(result => {
        if (!result?.saved) throw Error('failed');
      })
      .catch(() => {
        if (field === 'reading' && seq === readingSaveSeq.current) setPreferredReading(latestReading.current);
        setMessage(t('errors.pageActionSaveFailed'));
      });
  }
  // 未开始翻译时点击模式切换仅更新偏好；已开始翻译或快捷键触发时立即应用到页面。
  function selectReading(next: Reading, start = true) {
    setPreferredReading(next);
    savePreference('reading', next);
    if (start || mode) show(next);
  }
  const [popup, setPopup] = useState(''),
    [result, setResult] = useState('');
  const port = useRef<chrome.runtime.Port | null>(null);
  const timer = useRef(0);
  const hovering = useRef(false);
  const toolsRef = useRef<HTMLDivElement>(null);
  const hasPopover = (el: HTMLElement | null = toolsRef.current) =>
    !!el?.querySelector('.cb-picker:popover-open,.cb-language-popup:popover-open');
  const suppressed = hidden || (b.fullscreen && full);
  function close() {
    clearTimeout(timer.current);
    setPanel('');
    setOpen(false);
  }
  function enter() {
    hovering.current = true;
    clearTimeout(timer.current);
    setHeight(viewportHeight());
    if (!drag && !open) setTimer(() => setOpen(true), b.hover ? b.delay : 0);
  }
  function setTimer(fn: () => void, delay: number) {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(fn, delay);
  }
  function dismiss() {
    const active = port.current;
    port.current = null;
    try {
      active?.disconnect();
    } catch {
      // 扩展重载时旧端口可能已失效。
    }
    setPopup('');
    setResult('');
    setMessage('');
    setUndo('');
  }
  useEffect(() => {
    const resize = () => setHeight(viewportHeight()),
      fullscreen = () => setFull(!!document.fullscreenElement);
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    document.addEventListener('fullscreenchange', fullscreen);
    return () => {
      window.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('resize', resize);
      document.removeEventListener('fullscreenchange', fullscreen);
      clearTimeout(timer.current);
      try {
        port.current?.disconnect();
      } catch {
        // 忽略上下文失效时的断开异常。
      }
    };
  }, []);
  useEffect(() => {
    close();
    dismiss();
  }, [url]);
  useEffect(() => {
    if (suppressed || drag || !b.hover) {
      hovering.current = false;
      close();
    }
  }, [suppressed, drag, b.hover]);
  useEffect(() => {
    if (p?.error) setMessage(l(p.error === 'quota' ? 'quota' : 'unsupported'));
  }, [p?.error]);
  useEffect(() => {
    if (!message) return;
    const timeout = setTimeout(() => {
      setMessage('');
      setUndo('');
    }, undo ? 60000 : 6500);
    return () => clearTimeout(timeout);
  }, [message, undo]);
  async function run(a: Shortcut, token?: string) {
    close();
    try {
      if (a.id === 'translate') {
        show(mode ? null : selectedMode);
        return;
      }
      if (a.id === 'tabs') {
        setMessage(l(token ? 'undo' : 'group') + '…');
        setUndo('');
        const r = await call({ id: a.id, op: 'tabs', undo: token });
        setMessage(l(r.error ?? (token && r.status === 'done' ? 'undone' : r.status)));
        setUndo(r.undo ?? '');
        return;
      }
      // 内置「总结 / 提取」直接交由侧边栏 Agent 走正常对话与读页工具，不再抓取纯文本快照。
      if (!isCustom(a.id)) {
        const r = await call({
          id: a.id,
          op: 'panel',
          request: crypto.randomUUID(),
        });
        if (r.error) setMessage(l(r.error));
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
      dismiss();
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
      if (e.defaultPrevented || e.isComposing || e.repeat || suppressed || !b.hover) return;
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
  const siteRule = location.hostname ? '*://' + location.hostname + '/*' : '';
  const canHideSite = !!siteRule && validatePagePattern(siteRule) === null;
  async function hideBall(scope: string) {
    close();
    if (mode) show(null);
    if (scope === 'visit') {
      hide(true);
      return;
    }
    const s = resolvePageInteractionSettings(await pageInteractionSettings.getValue());
    if (scope === 'site') {
      if (!canHideSite) return;
      s.ballPages = {
        ...s.ballPages,
        exclude: [...new Set([...s.ballPages.exclude, siteRule])],
      };
    } else s.showFloatingBall = false;
    await pageInteractionSettings.setValue(s);
  }
  if (suppressed) return null;
  const center = Math.min(height - size / 2, Math.max(size / 2, height * ratio));
  // 关闭按钮沿悬浮球内侧弧线向下偏移 45°，贴近视口底边时沿同一弧线向内收拢，避免超出底边或被球体遮挡。
  const closeRadius = size / 2 + 4;
  const closeOffset = closeRadius * Math.SQRT1_2;
  const closeTop = Math.max(0, Math.min(height - 18, Math.round(center + closeOffset - 9)));
  const closeDy = closeTop + 9 - center;
  const closeDx = Math.sqrt(Math.max(0, closeRadius * closeRadius - closeDy * closeDy));
  const closeSide = Math.round(size / 2 + closeDx - 9);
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
  const progressStyle = p ? ({ '--cb-progress': `${percent}%` } as CSSProperties) : undefined;
  // 进度环直接挂进悬浮球按钮内部，避免横向滚动条/缩放/拖拽引起的位置漂移。
  const ballRing =
    p && !expanded && !drag ? (
      <span aria-hidden="true" className="cb-ball-ring" style={progressStyle} />
    ) : null;
  const settings = (translation = false) => {
    close();
    void call({ op: 'settings', translation });
  };
  return (
    <>
      {mode === 'only' && learning && (
        <LearningCards key={JSON.stringify([target, learning, url])} learning={learning} target={target} dark={dark} preset={preset} />
      )}
      <div
        ref={toolsRef}
        onClickCapture={(e) => {
          if (!e.isTrusted) e.stopPropagation();
        }}
        className="cb-tools"
        data-theme={dark ? 'dark' : 'light'}
        data-theme-preset={preset}
        onPointerEnter={enter}
        onPointerLeave={(e) => {
          hovering.current = false;
          if (!hasPopover(e.currentTarget)) setTimer(close, 300);
        }}
        onFocus={() => {
          clearTimeout(timer.current);
          setHeight(viewportHeight());
          setOpen(true);
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget) && !hovering.current && !hasPopover(e.currentTarget))
            setTimer(close, 300);
        }}
      >
        <div onPointerDown={close} onPointerEnter={() => { if (!hasPopover()) setPanel(''); }}>
          {isValidElement<{ title?: string; children?: ReactNode }>(children) && (progress || ballRing)
            ? cloneElement(
                children,
                progress ? { title: progress } : undefined,
                ...(Array.isArray(children.props.children)
                  ? children.props.children
                  : children.props.children === undefined
                    ? []
                    : [children.props.children]),
                ballRing,
              )
            : children}
        </div>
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
            {expanded &&
              actions.slice(0, count).map((a, i) => {
                const trans = a.id === 'translate',
                  name = trans && mode ? l('source') : actionTitle(a);
                const focus = () => {
                  if (!hasPopover()) setPanel(trans ? 'translate' : '');
                };
                return (
                  <div
                    className="cb-item"
                    key={a.id}
                    style={{ [side]: Math.max(0, (size - 36) / 2), top: y(i) - 24 }}
                    onPointerEnter={focus}
                    onFocus={focus}
                  >
                    <button
                      className={trans && p ? 'cb-translate-ring' : undefined}
                      style={{ width: 36, height: 36, ...(trans && progressStyle ? progressStyle : {}) }}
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
            <button
              aria-label={l('settings')}
              style={{
                position: 'fixed',
                zIndex: 2147483646,
                [side]: closeSide,
                top: closeTop,
                width: 18,
                height: 18,
              }}
              onClick={() => setPanel('close')}
            >
              <X size={13} />
            </button>
            {panel === 'close' && (
              <section style={sheet(center - 50, 160)}>
                {(['visit', ...(canHideSite ? (['site'] as const) : []), 'off'] as const).map((k) => (
                  <button key={k} onClick={() => void hideBall(k)}>
                    {l(k)}
                  </button>
                ))}
                <button onClick={() => settings()}>{l('settings')}</button>
              </section>
            )}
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
              <section style={{ ...sheet(center, 260), [side]: size + 54, maxWidth: `calc(100vw - ${size + 62}px)` }}>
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
                  <button
                    className="cb-translation-settings"
                    aria-label={l('settings')}
                    title={l('settings')}
                    onClick={() => settings(true)}
                  >
                    <Settings size={15} />
                  </button>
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
                    <button key={m} aria-pressed={selectedMode === m} onClick={() => selectReading(m, false)}>
                      {l(m)}
                    </button>
                  ))}
                </div>
                <TranslationDirection ball={b} compact change={savePreference} />
                {!supportsDirection(b.service, b.sourceLanguage, target) && <p role="alert">{l('chineseEnglish')}</p>}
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
                        {blocked === 'unknown' && <p role="alert">{t('settings.pageInteraction.learning.unknownSource')}</p>}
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
                  {p ? (
                    <button onClick={() => reader.current?.pause(!p.paused)}>
                      {p.paused ? <Play size={15} /> : <Pause size={15} />}
                      <span>{l(p.paused ? 'resume' : 'pause')}</span>
                    </button>
                  ) : (
                    <button onClick={() => show(selectedMode)}>
                      <Play size={15} />
                      <span>{l('start')}</span>
                    </button>
                  )}
                  <button
                    disabled={!p}
                    onClick={() => {
                      show(null);
                      close();
                    }}
                  >
                    <RotateCcw size={15} />
                    <span>{l('source')}</span>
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
            {message && undo && actions.some((a) => a.id === 'tabs') && (
              <button
                onClick={() => {
                  const tabsAction = actions.find((a) => a.id === 'tabs');
                  if (tabsAction) void run(tabsAction, undo);
                }}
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
