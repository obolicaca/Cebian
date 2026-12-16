import { type Ref, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronLeft, Globe, Plus, Search, X } from 'lucide-react';
import { ServiceMark, translationGroups } from '@/components/common/TranslationServices';
import { t } from '@/lib/i18n';
import { label } from '@/lib/page-actions/ball-labels';
import type { BallOptions, Service } from '@/lib/page-actions/ball';
import type { ModelIdentity } from '@/lib/persistence/storage';
import { call } from './useReading';

type Provider = { provider: string; label: string };
type Catalog = {
  groups: (Provider & { models: { id: string; name: string }[] })[];
  editable: Provider[];
};
type View = 'service' | 'transModel' | 'addTranslationModel';

export function TranslationChoice({ ball, side, choose, modelPicker }: {
  modelPicker: Ref<(button: HTMLButtonElement) => void>;
  ball: BallOptions;
  side: 'left' | 'right';
  choose: (service: Service, model?: ModelIdentity, add?: boolean) => Promise<void>;
}) {
  const [view, setView] = useState<View>();
  const [catalog, setCatalog] = useState<Catalog>();
  const [query, setQuery] = useState('');
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef<View | undefined>(undefined);
  const model = ball.translationModel;
  const active = catalog?.groups.find(group => group.provider === model?.provider)
    ?.models.find(item => item.id === model?.modelId);

  useEffect(() => {
    if (ball.service !== 'model' && view !== 'transModel') return;
    let current = true;
    const load = () => {
      void call({ op: 'translationModels' }).then(result => {
        if (!current) return;
        if (result?.groups) setCatalog(result);
        else setFailed(true);
      }).catch(() => { if (current) setFailed(true); });
    };
    load();
    const refresh = (changes: Record<string, unknown>) => {
      if ('customProviders' in changes || 'providerCredentials' in changes) load();
    };
    if (!chrome.runtime?.id) return () => { current = false; };
    chrome.storage.onChanged.addListener(refresh);
    return () => {
      current = false;
      if (chrome.runtime?.id) chrome.storage.onChanged.removeListener(refresh);
    };
  }, [ball.service, view]);

  useLayoutEffect(() => {
    const popup = menu.current;
    if (!popup || !view) return;
    popup.showPopover();
    function place() {
      if (!popup || !trigger.current) return;
      const card = popup.closest('.cb-translate')!.getBoundingClientRect();
      const width = popup.offsetWidth;
      const left = side === 'right' ? card.left - width - 10 : card.right + 10;
      const fallback = side === 'right' ? card.right - width : card.left;
      const x = left < 6 || left + width > innerWidth - 6 ? fallback : left;
      popup.style.left = Math.max(6, Math.min(x, innerWidth - width - 6)) + 'px';
      popup.style.top = Math.max(6, Math.min(card.top, innerHeight - popup.offsetHeight - 6)) + 'px';
    }
    place();
    popup.scrollTop = 0;
    popup.querySelector<HTMLElement>('[aria-pressed=true],input,select,button.cb-choice')?.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(popup);
    window.addEventListener('resize', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [view, side]);

  function open(next: View) {
    setQuery('');
    setFailed(false);
    setView(next);
  }
  useImperativeHandle(modelPicker, () => (button) => {
    trigger.current = button;
    open('transModel');
  });
  function close() {
    menu.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
    setView(undefined);
  }
  async function save(service: Service, identity?: ModelIdentity, add = false) {
    if (saving) return;
    setSaving(true);
    try {
      await choose(service, identity, add);
      close();
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }
  function row(key: 'service' | 'transModel', name: string) {
    return (
      <div className="cb-service-row">
        {key === 'service' && <Globe size={16} aria-hidden="true" />}
        <span>{label(key)}</span>
        <button type="button" aria-expanded={view === key} aria-haspopup="dialog"
          aria-label={`${label(key)} · ${name}`} title={name}
          onPointerDown={() => {
            wasOpen.current = menu.current?.matches(':popover-open') ? view : undefined;
          }}
          onClick={event => {
            const prev = event.detail !== 0 ? wasOpen.current : undefined;
            wasOpen.current = undefined;
            if (prev === key) return;
            trigger.current = event.currentTarget;
            if (view === key) close();
            else open(key);
          }}>
          {key === 'service' && <ServiceMark service={ball.service} className="cb-brand" />}
          <span>{name}</span><ChevronDown size={14} />
        </button>
      </div>
    );
  }
  const search = query.trim().toLowerCase();
  const groups = catalog?.groups.map(group => ({
    ...group,
    models: group.models.filter(item => `${group.label} ${item.name} ${item.id}`.toLowerCase().includes(search)),
  })).filter(group => group.models.length);
  return (
    <>
      {row('service', label(ball.service))}
      {ball.service === 'model' && row('transModel', active?.name || model?.modelId || t('chat.model.select'))}
      {view && (
        <div ref={menu} popover="auto" role="dialog" aria-label={label(view)} className="cb-picker" data-view={view}
          onToggle={e => { if (!e.currentTarget.matches(':popover-open')) setView(undefined); }}
          onKeyDown={event => {
            event.stopPropagation();
            if (event.key === 'Escape') {
              event.preventDefault();
              close();
            }
          }}>
          <header>
            {view !== 'service' && <button aria-label={t('common.back')} onClick={() =>
              open(view === 'transModel' ? 'service' : 'transModel')}><ChevronLeft size={16} /></button>}
            <strong>{label(view)}</strong>
            <button aria-label={t('common.cancel')} onClick={close}><X size={16} /></button>
          </header>
          {failed && <p role="alert">{label('failed')}</p>}
          {view === 'service' && translationGroups.map(({ key, options, paired }) => (
            <div className="cb-service-group" key={key}>
              <div className="cb-caption">{label(key)}</div>
              <div className={paired ? 'cb-pair' : undefined}>
                {options.map(service => (
                  <button className="cb-choice" key={service} aria-pressed={ball.service === service}
                    onClick={() => service === 'model' ? open('transModel') : void save(service)}>
                    <ServiceMark service={service} className="cb-brand" />
                    {label(service)}
                  </button>
                ))}
              </div>
            </div>
          ))}
          {view === 'transModel' && <>
            <label className="cb-model-search">
              <Search size={15} aria-hidden="true" />
              <input type="search" placeholder={t('chat.model.searchPlaceholder')} value={query}
                onChange={e => setQuery(e.target.value)} />
            </label>
            {!catalog && !failed && <p>{t('common.loading')}</p>}
            {groups?.length === 0 && <p>{t('chat.model.notFound')}</p>}
            {groups?.map(({ provider, label: name, models }) => (
              <div key={provider} className="cb-service-group">
                <div className="cb-caption">{name}</div>
                {models.map(item => {
                  const selected = provider === model?.provider && item.id === model.modelId;
                  return <button key={item.id} className="cb-choice" aria-pressed={selected} title={item.id}
                    onClick={() => void save('model', { provider, modelId: item.id })}>
                    <span className="cb-choice-label">{item.name || item.id}</span>
                    <Check size={14} aria-hidden="true" />
                  </button>;
                })}
              </div>
            ))}
            {!!catalog?.editable.length && <button className="cb-add" onClick={() => open('addTranslationModel')}>
              <Plus size={15} />{label('addTranslationModel')}
            </button>}
            <button onClick={() => void call({ op: 'settings', providers: true })}>{t('chat.model.addMore')}</button>
          </>}
          {view === 'addTranslationModel' && (
            <form onSubmit={event => {
              event.preventDefault();
              if (!event.isTrusted) return;
              const data = new FormData(event.currentTarget);
              const modelId = String(data.get('id')).trim();
              if (modelId) void save('model', { provider: String(data.get('provider')), modelId }, true);
            }}>
              <label>{t('settings.nav.providers')}
                <select name="provider">{catalog?.editable.map(item =>
                  <option key={item.provider} value={item.provider}>{item.label}</option>)}</select>
              </label>
              <label>{label('modelIdentifier')}<input name="id" required maxLength={256} autoComplete="off" pattern=".*\S.*" /></label>
              <button type="submit" disabled={saving} className="cb-add">{label('addAndUse')}</button>
            </form>
          )}
        </div>
      )}
    </>
  );
}
