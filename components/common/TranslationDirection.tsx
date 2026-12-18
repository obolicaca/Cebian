import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronDown, Search, X } from 'lucide-react';
import { getDisplayLanguage, getUiLanguage } from '@/lib/i18n';
import { translationLanguages } from '@/lib/page-actions/learning';
import type { BallOptions } from '@/lib/page-actions/ball';
import { label } from '@/lib/page-actions/ball-labels';

type Field = 'sourceLanguage' | 'language';

export function languageName(code: string, names: Intl.DisplayNames) {
  if (code === 'zh-CN') return label('simplified');
  if (code === 'zh-TW') return label('traditionalTW');
  if (code === 'zh-HK') return label('traditionalHK');
  try {
    return names.of(code) || code;
  } catch {
    return code;
  }
}

export function pairName(pair: Pick<BallOptions, Field>) {
  const names = new Intl.DisplayNames([getDisplayLanguage()], { type: 'language' });
  const source = pair.sourceLanguage ? languageName(pair.sourceLanguage, names) : label('detectLanguage');
  return `${source} → ${languageName(pair.language || getUiLanguage(), names)}`;
}

function languageNames(code: string, names: Intl.DisplayNames) {
  const name = languageName(code, names);
  const native = code.startsWith('zh-') ? '' : new Intl.DisplayNames([code], { type: 'language' }).of(code);
  return { code, name, native: native !== name ? native : '' };
}

export function TranslationDirection({ ball, change, compact = false }: {
  ball: Pick<BallOptions, Field>;
  change: (field: Field, value: string) => void;
  compact?: boolean;
}) {
  const [field, setField] = useState<Field>('sourceLanguage');
  const [query, setQuery] = useState('');
  const popup = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef<Field | undefined>(undefined);
  const locale = getDisplayLanguage();
  const names = useMemo(() => new Intl.DisplayNames([locale], { type: 'language' }), [locale]);
  const languages = useMemo(() => {
    const english = new Intl.DisplayNames(['en'], { type: 'language' });
    return translationLanguages.map(code => ({ ...languageNames(code, names), english: english.of(code) }));
  }, [names]);
  const target = languageName(getUiLanguage(), names);
  const title = (key: Field) => label(key === 'language' ? 'target' : 'originalLanguage');
  const defaults = field === 'language'
    ? { code: '', name: label('follow'), native: target }
    : { code: '', name: label('detectLanguage'), native: '' };
  const options = [{ ...defaults, english: '' }, ...languages]
    .filter(item => [item.name, item.native, item.english, item.code].join(' ').toLowerCase().includes(query.trim().toLowerCase()));

  function close() {
    popup.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }
  function place() {
    const menu = popup.current;
    const button = trigger.current;
    if (!menu || !button || !menu.matches(':popover-open')) return;
    const rect = button.getBoundingClientRect();
    const panel = button.closest('.cb-translate')?.getBoundingClientRect();
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    let left = rect.left;
    let top = rect.bottom + 6;
    if (panel && (panel.left >= width + 16 || innerWidth - panel.right >= width + 16)) {
      left = panel.left >= width + 16 ? panel.left - width - 10 : panel.right + 10;
      top = panel.top;
    } else if (top + height > innerHeight && rect.top > innerHeight - rect.bottom) {
      top = rect.top - height - 6;
    }
    menu.style.left = Math.max(6, Math.min(innerWidth - width - 6, left)) + 'px';
    menu.style.top = Math.max(6, Math.min(innerHeight - height - 6, top)) + 'px';
  }
  useEffect(() => {
    const menu = popup.current;
    if (!menu) return;
    const observer = new ResizeObserver(place);
    observer.observe(menu);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, []);
  function selector(key: Field) {
    const code = ball[key];
    const value = code ? languageName(code, names) : key === 'sourceLanguage' ? label('detectLanguage')
      : compact ? target : `${label('followShort')} · ${target}`;
    const displayCode = code || (key === 'language' ? getUiLanguage() : '');
    const shortName = compact && (displayCode === 'zh-TW' || displayCode === 'zh-HK')
      ? label(displayCode === 'zh-TW' ? 'shortTW' : 'shortHK') : value;
    return (
      <div className="cb-direction-field">
        {!compact && <span>{title(key)}</span>}
        <button className={compact ? undefined : 'task-select-control library-filter-trigger text-left'}
          type="button" aria-haspopup="dialog" aria-label={`${title(key)} · ${value}`} title={value}
          onPointerDown={() => {
            wasOpen.current = popup.current?.matches(':popover-open') ? field : undefined;
          }}
          onClick={event => {
            const prev = event.detail !== 0 ? wasOpen.current : undefined;
            wasOpen.current = undefined;
            if (prev === key) return;
            const menu = popup.current;
            if (menu?.matches(':popover-open')) {
              if (field === key) {
                close();
                return;
              }
              trigger.current = event.currentTarget;
              setField(key);
              setQuery('');
              place();
              return;
            }
            trigger.current = event.currentTarget;
            setField(key);
            setQuery('');
            menu?.showPopover();
          }}>
          <span>{shortName}</span><ChevronDown className={compact ? undefined : 'task-select-chevron'} size={14} />
        </button>
      </div>
    );
  }
  return (
    <div className={`cb-direction ${compact ? 'cb-direction-compact' : ''}`}>
      {selector('sourceLanguage')}
      <ArrowRight size={16} />
      {selector('language')}
      <div className="cb-language-popup" popover="auto" ref={popup} role="dialog" aria-label={title(field)}
        onToggle={event => {
          if (event.currentTarget.matches(':popover-open')) {
            place();
            event.currentTarget.querySelector('input')?.focus({ preventScroll: true });
            event.currentTarget.querySelector('.cb-language-list')?.scrollTo(0, 0);
          }
        }}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            close();
          }
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input,.cb-language-list button'));
          const index = items.indexOf(event.target as HTMLElement);
          if (event.key === 'Enter' && index === 0 && options.length) {
            event.preventDefault();
            close();
            change(field, options[0].code);
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
          }
        }}>
        <div className="cb-language-title"><strong>{title(field)}</strong>
          <button type="button" onClick={close} aria-label={label('closeLanguages')}><X size={16} /></button>
        </div>
        <label className="cb-language-search"><Search size={15} />
          <input type="search" placeholder={label('searchLanguages')} value={query} onChange={e => setQuery(e.target.value)} />
        </label>
        <div className="cb-language-list">
          {options.map(({ code, name, native }) => (
            <button type="button" key={code} aria-pressed={ball[field] === code} onClick={() => { close(); change(field, code); }}>
              <Check size={15} aria-hidden="true" />
              <span>{name}{native && <small>{native}</small>}</span>
            </button>
          ))}
          {!options.length && <div role="status">{label('noLanguages')}</div>}
        </div>
      </div>
    </div>
  );
}
