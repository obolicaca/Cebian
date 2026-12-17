import { useEffect, useRef } from 'react';
import { ChevronDown, Globe, Sparkles, X } from 'lucide-react';
import { t } from '@/lib/i18n';
import { label } from '@/lib/page-actions/ball-labels';
import type { SelectionSource } from '@/lib/page-actions/selection-translation';
import { ServiceMark, translationGroups } from './TranslationServices';

const pickerStyle = `
.cb-selection-picker {display:inline-flex;align-items:center;gap:6px;max-width:100%;min-width:0;cursor:pointer;color:inherit;font:inherit;background:transparent;border:1px solid var(--line,var(--border,#ddd));border-radius:8px;padding:7px 11px}
.cb-selection-picker span {white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cb-selection-picker svg {flex:none}
.cb-selection-picker.temporary {margin-left:auto;max-width:56%;font-size:12px;border:none;padding:4px 6px;color:var(--chat-muted,var(--muted-foreground,#68707d))}
.cb-selection-picker:hover,.cb-source-panel button:hover {background:var(--subtle,var(--muted,#f4f4f5))}
.cb-source-panel {position:fixed;inset:auto;margin:0;box-sizing:border-box;width:min(338px,100vw - 16px);max-height:calc(100dvh - 16px);overflow:auto;overscroll-behavior:contain;padding:10px;background:var(--surface,var(--popover,#fff));color:var(--ink,var(--popover-foreground,#1c1917));font:13px/1.4 system-ui,sans-serif;border:1px solid var(--line,var(--border,#d6d3d1));box-shadow:var(--card-shadow,0 8px 26px rgb(0 0 0 / 16%));border-radius:14px;text-align:left;cursor:auto;backdrop-filter:var(--picker-blur,none);-webkit-backdrop-filter:var(--picker-blur,none)}
.cb-source-panel button {display:flex;align-items:center;gap:7px;cursor:pointer;font:inherit;color:inherit;background:transparent;border:0;border-radius:8px;text-align:left;width:100%;min-width:0;padding:7px;min-height:36px;overflow-wrap:anywhere}
.cb-source-panel button[aria-pressed=true] {color:var(--accent,var(--primary,#bf4205));background:color-mix(in srgb,var(--accent,var(--primary,#bf4205)) 12%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--accent,var(--primary,#bf4205)) 45%,transparent)}
.cb-source-panel small {font-size:12px;color:var(--chat-muted,var(--muted-foreground,#6e6761));display:block;margin:7px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cb-source-panel button small {margin:0 0 0 auto;max-width:45%}
.cb-source-panel .brand {display:grid;place-items:center;flex:none;width:22px;height:22px;background:var(--brand-bg,var(--card,#fff));border:1px solid var(--line,var(--border,#d6d3d1));border-radius:6px;font-weight:600}
[data-theme='dark'] .cb-source-panel {box-shadow:var(--card-shadow,0 12px 32px rgb(0 0 0 / 44%))}
[data-theme='dark'] .cb-source-panel .brand {background:var(--brand-bg,color-mix(in srgb,var(--foreground) 90%,transparent))}
.cb-source-panel .paired {display:grid;grid-template-columns:1fr 1fr;gap:4px}
.cb-source-panel .paired button:not(:hover,[aria-pressed=true]) {background:color-mix(in srgb,currentColor 6%,transparent)}
.cb-source-panel .heading {display:flex;align-items:center;justify-content:space-between;padding-left:7px;font-weight:600}
.cb-source-panel .heading button {width:auto;min-height:28px}
`;

export function SelectionSourcePicker({ value, web, ai, temporary, onChange }: {
  value: SelectionSource;
  web: string;
  ai?: string;
  temporary?: boolean;
  onChange: (source: SelectionSource) => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef(false);
  const title = t('pageActions.translation.source');
  const current = value === 'ai' ? ai || t('pageActions.translation.ai') : value === 'follow'
    ? temporary ? web : `${t('pageActions.translation.followService')} · ${web}` : label(value);
  function place() {
    const menu = panel.current;
    const button = trigger.current;
    if (!menu || !button || !menu.matches(':popover-open')) return;
    const rect = button.getBoundingClientRect();
    const card = button.closest('.cebian-selection-chat')?.getBoundingClientRect();
    if (card && Math.max(card.left, innerWidth - card.right) >= menu.offsetWidth + 16) {
      const left = card.right + menu.offsetWidth + 16 <= innerWidth ? card.right + 8 : card.left - menu.offsetWidth - 8;
      menu.style.left = `${left}px`;
      menu.style.top = `${Math.max(8, Math.min(card.top, innerHeight - menu.offsetHeight - 8))}px`;
      return;
    }
    menu.style.left = `${Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, rect.right - menu.offsetWidth))}px`;
    const top = rect.bottom + 6 + menu.offsetHeight < innerHeight ? rect.bottom + 6 : rect.top - menu.offsetHeight - 6;
    menu.style.top = `${Math.max(8, top)}px`;
  }
  useEffect(() => {
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, []);
  function choose(source: SelectionSource) {
    panel.current?.hidePopover();
    if (value !== source) onChange(source);
  }
  return <>
    <style>{pickerStyle}</style>
    <button type="button" className={`cb-selection-picker${temporary ? ' temporary' : ''}`}
      aria-haspopup="dialog" title={current} aria-label={`${title} · ${current}`}
      onPointerDown={event => {
        event.stopPropagation();
        wasOpen.current = !!panel.current?.matches(':popover-open');
      }}
      onClick={event => {
        const openBefore = event.detail !== 0 && wasOpen.current;
        wasOpen.current = false;
        if (openBefore) return;
        const menu = panel.current;
        if (!menu) return;
        if (menu.matches(':popover-open')) {
          menu.hidePopover();
          return;
        }
        trigger.current = event.currentTarget;
        menu.showPopover();
        place();
      }}><span>{current}</span><ChevronDown size={15}/></button>
    <div ref={panel} popover="auto" role="dialog" aria-label={title} className="cb-source-panel"
      onClickCapture={event => { if (temporary && !event.nativeEvent.isTrusted) event.stopPropagation(); }}
      onPointerDown={event => event.stopPropagation()}>
      <div className="heading">{title}<button type="button" aria-label={t('pageActions.result.close')} onClick={() => panel.current?.hidePopover()}><X size={15}/></button></div>
      {temporary && <button type="button" aria-pressed={value === 'ai'} onClick={() => choose('ai')}>
        <Sparkles size={16}/>{t('pageActions.translation.ai')}<small>{ai}</small></button>}
      <button type="button" aria-pressed={value === 'follow'} onClick={() => choose('follow')}>
        <Globe size={16}/>{t('pageActions.translation.followService')}<small>{web}</small></button>
      {translationGroups.map(({ key, options, paired }) => key !== 'aiGroup' && <div key={key}>
        <small>{label(key)}</small><div className={paired ? 'paired' : undefined}>
          {options.map(service => service !== 'model' && service !== 'chat' && <button type="button" key={service}
            aria-pressed={value === service} onClick={() => choose(service)}>
            <ServiceMark service={service} className="brand"/>{label(service)}</button>)}
        </div></div>)}
      {temporary && <small>{t('pageActions.translation.temporary')}</small>}
    </div>
  </>;
}
