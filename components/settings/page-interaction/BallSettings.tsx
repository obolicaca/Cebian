import { useEffect, useRef, useState, useId, type ComponentProps, type ReactNode } from 'react';
import { ActionList, shortcutLabel } from './ActionControls';
import { ChevronDown, Keyboard, X } from 'lucide-react';
import { toast } from 'sonner';
import { getUiLanguage, t } from '@/lib/i18n';
import { BallIcon, icons } from '@/components/common/BallIcon';
import { ModelSelector } from '@/components/chat/ModelSelector';
import { TaskSelect } from '@/components/tasks/TaskSelect';
import { Switch } from '@/components/ui/switch';
import { Slider } from '@/components/ui/slider';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { CodeMirrorEditor } from '@/components/editor/CodeMirrorEditor';
import { useIsDark } from '@/hooks/useIsDark';
import { Label } from '@/components/ui/label';
import {
  SettingsCard,
  SettingsChipRadioGroup,
  SettingsEditorShell,
  SettingsGroup,
  SettingsHeader,
  SettingsRow,
  SettingsValueBadge,
} from '@/components/settings/SettingsPrimitives';
import { PageScopeEditor } from './PageScopeEditor';
import { LearningSettings } from './LearningSettings';
import '@/assets/translation-direction.css';
import { TranslationDirection } from '@/components/common/TranslationDirection';
import { TranslationServicePicker } from './TranslationServicePicker';
import { PagePatternsEditor } from './PagePatternsEditor';
import { useStorageItem } from '@/hooks/useStorageItem';
import { providerCredentials, customProviders, type ModelIdentity } from '@/lib/persistence/storage';
import { isUnrestrictedPageScope, resolvePageScope } from '@/lib/page-actions/match';
import {
  isFreeService,
  isChineseEnglishOnly,
  supportsDirection,
  isCustom,
  removeBallAction,
  resolveBall,
  shortcutKey,
  ShortcutConflict,
  type BallOptions,
  type Shortcut,
} from '@/lib/page-actions/ball';
import { actionTitle, defaultPrompt, label as l } from '@/lib/page-actions/ball-labels';

type Props = {
  ball: BallOptions;
  update: (v: Partial<BallOptions> | ((b: BallOptions) => Partial<BallOptions>)) => Promise<void>;
};
const row = 'flex flex-wrap items-center justify-between gap-2';
function jump(id: string) {
  const el = document.getElementById('ball-' + id);
  el?.scrollIntoView({ block: 'start' });
}
type OpenShortcut = (id: string, cache?: boolean) => void;

export function BallJump({ disabled, hover, open }: { disabled: boolean; hover: boolean; open: OpenShortcut }) {
  return (
    <TaskSelect
      disabled={disabled}
      aria-label={l('jump')}
      value=""
      onChange={({ target: { value } }) => {
        if (value === 'translation' || value === 'cache') open('translate', value === 'cache');
        else if (value === 'group') open('tabs');
        else jump(value);
      }}
      className="library-filter-trigger disabled:opacity-50"
    >
      <option value="" disabled>
        {l('jump')}
      </option>
      <option value="appearance">{t('settings.pageInteraction.ball.appearance')}</option>
      {(['actions', 'translation', 'cache', 'group', 'scope'] as const).map((id) => (
        <option key={id} value={id} disabled={!hover && id !== 'actions' && id !== 'scope'}>
          {l(id)}
        </option>
      ))}
    </TaskSelect>
  );
}
function Toggle({ text, value, change }: { text: string; value: boolean; change: (v: boolean) => void }) {
  return (
    <label className={`${row} text-sm`}>
      {text}
      <Switch checked={value} onCheckedChange={change} />
    </label>
  );
}
export function BallSlider({ title, display, ...props }: ComponentProps<typeof Slider> & {
  title: string;
  display: string;
}) {
  const id = useId();
  return (
    <SettingsRow
      layout="responsive"
      labelId={id}
      title={title}
      control={
        <div className="flex items-center gap-3 @min-[30rem]:w-56">
          <Slider {...props} className="min-w-0 flex-1" aria-labelledby={id} aria-valuetext={display} />
          <SettingsValueBadge className="min-w-[3.7rem] whitespace-nowrap">{display}</SettingsValueBadge>
        </div>
      }
    />
  );
}

function BallDelay({ ball, update }: Props) {
  const [delay, set] = useState<number>();
  return (
    <BallSlider
      title={l('delay')}
      display={`${delay ?? ball.delay} ms`}
      min={0}
      max={1000}
      step={10}
      disabled={!ball.hover}
      value={[delay ?? ball.delay]}
      onValueChange={([v]) => set(v)}
      onValueCommit={([v]) =>
        void update({ delay: v }).finally(() => set((prev) => (prev === v ? undefined : prev)))
      }
    />
  );
}
export function ModelField({
  required = false,
  title,
  value,
  change,
}: {
  title: string;
  value?: ModelIdentity;
  change: (v?: ModelIdentity) => void;
  required?: boolean;
}) {
  const [providers] = useStorageItem(providerCredentials, {});
  const [custom] = useStorageItem(customProviders, []);
  return (
    <div className={row}>
      <span>{title}</span>
      <div className="max-w-full min-w-0">
        <ModelSelector
          configuredProviders={providers}
          customProviders={custom}
          activeModel={value ?? null}
          onSelect={(provider, modelId) => change({ provider, modelId })}
          inheritOption={required ? undefined : { label: l('chat'), onSelect: () => change() }}
        />
      </div>
    </div>
  );
}
function Radios<T extends string>({
  title,
  labelId,
  choices,
  value,
  change,
}: {
  title: string;
  labelId?: string;
  choices: [T, string][];
  value: T;
  change: (v: T) => void;
}) {
  const internalId = useId();
  const groupLabelId = title ? internalId : labelId;
  return (
    <div className="flex flex-col gap-2 @min-[30rem]:flex-row @min-[30rem]:items-center @min-[30rem]:justify-between @min-[30rem]:gap-4">
      {title && (
        <span id={internalId} className="text-sm font-medium">
          {title}
        </span>
      )}
      <SettingsChipRadioGroup
        value={value}
        labelId={groupLabelId}
        onChange={change}
        options={choices.map(([v, s]) => ({ value: v, getLabel: () => s }))}
      />
    </div>
  );
}
function SelectField({
  title,
  value,
  change,
  children,
}: {
  title: string;
  value: string;
  change: (s: string) => void;
  children: ReactNode;
}) {
  return (
    <label className={row}>
      {title}
      <TaskSelect className="library-filter-trigger" value={value} onChange={(e) => change(e.target.value)}>
        {children}
      </TaskSelect>
    </label>
  );
}
const iconTags = [
  'Sparkles',
  'FileText',
  'Languages',
  'ListChecks',
  'Globe',
  'Bookmark',
  'Search',
  'Link',
  'Image',
  'Code',
  'Pencil',
  'MessageSquare',
  'Brain',
  'Lightbulb',
  'BookOpen',
  'ChartColumn',
  'Star',
  'Mail',
  'Camera',
  'Folder',
  'Copy',
  'ScanText',
  'Table',
  'Download',
  'Zap',
  'LayoutGrid',
];
function keyInUse(ball: BallOptions, id: string, key: string) {
  return !!key && (key === ball.switchKey ||
    ball.actions.some(item => item.id !== id && item.key === key));
}

function ShortcutKeyField({ title, value, change, taken }: {
  title: string;
  value: string;
  change: (key: string) => void;
  taken: (key: string) => boolean;
}) {
  const id = useId();
  return (
    <div className={row}>
      <Label htmlFor={id}>{title}</Label>
      <div className="relative w-56 max-w-full">
        <Keyboard aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input id={id} className="cursor-pointer px-9 text-center" readOnly placeholder={l('unset')} value={shortcutLabel(value)}
          onKeyDown={event => {
            if (['Tab', 'Escape', 'Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.repeat) return;
            if (event.key === 'Backspace' || event.key === 'Delete') return change('');
            const key = shortcutKey(event);
            if (!key || /^(Ctrl|Meta)\+(Shift\+)?[TWNLPRQHSFKDUJ]$/.test(key) || taken(key)) {
              toast.error(l('conflict'));
              return;
            }
            change(key);
          }} />
        {value && <button type="button" aria-label={t('settings.pageInteraction.ball.clearKey', [title])}
          className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
          onClick={() => change('')}><X className="size-3.5" /></button>}
      </div>
    </div>
  );
}

export function ShortcutEditor({ action, ball, update, cancel, creating, cache }: Props & {
  action?: Shortcut;
  cancel: () => void;
  creating: boolean;
  cache: boolean;
}) {
  const [initial] = useState<Shortcut>(() => action ?? {
    id: 'custom:' + crypto.randomUUID(), enabled: true, scope: resolvePageScope(undefined), icon: 'Zap',
  });
  const [edits, setEdits] = useState<Partial<Shortcut>>({});
  const a = { ...initial, key: action?.key, ...edits };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [changes, setChanges] = useState<Partial<BallOptions>>({});
  const [show, toggle] = useState(false);
  const [query, search] = useState('');
  const [busy, wait] = useState(false);
  const isDark = useIsDark();
  const promptId = useId();
  const custom = isCustom(a.id);
  const defaultName = actionTitle({ ...a, name: undefined });
  const edit = (v: Partial<Shortcut>) => setEdits(previous => ({ ...previous, ...v }));
  const draft = resolveBall({ ...ball, ...changes });
  const keyConflict = (current: BallOptions) => {
    const mainKey = edits.key ?? current.actions.find(item => item.id === a.id)?.key ?? '';
    const switchKey = changes.switchKey ?? current.switchKey;
    return (edits.key !== undefined && keyInUse({ ...current, switchKey }, a.id, mainKey)) ||
      (changes.switchKey !== undefined && !!switchKey && (switchKey === mainKey ||
        current.actions.some(item => item.id !== a.id && item.key === switchKey)));
  };
  const missingModel = a.id === 'translate' && draft.service === 'model' && !draft.translationModel;
  const valid = !missingModel && (!custom || !!(a.name?.trim() && a.prompt?.trim()));
  const change: Props['update'] = async patch => {
    setChanges(previous => {
      const next = typeof patch === 'function' ? patch(resolveBall({ ...ball, ...previous })) : patch;
      return { ...previous, ...next };
    });
  };
  useEffect(() => {
    if (cache) jump('cache');
  }, [cache]);

  async function save() {
    wait(true);
    try {
      await update(current => {
        if (!current.hover) throw new Error('Shortcuts disabled');
        if (keyConflict(current)) throw new ShortcutConflict();
        const saved = { ...edits };
        if ('name' in saved) {
          const name = saved.name?.trim();
          saved.name = name === defaultName ? undefined : name;
        }
        if ('prompt' in saved) saved.prompt = saved.prompt?.trim() || undefined;
        if (!creating && !current.actions.some(item => item.id === a.id)) throw Error('Shortcut removed');
        const actions = creating ? [...current.actions, { ...initial, ...saved }] : current.actions.map(item =>
          item.id === a.id ? { ...item, ...saved } : item);
        return { ...changes, actions };
      });
      if (mounted.current) cancel();
    } catch {
      if (mounted.current) wait(false);
    }
  }

  if (!ball.hover) {
    return (
      <SettingsEditorShell
        className="page-interaction-settings"
        header={<SettingsHeader onBack={cancel} title={t('settings.pageInteraction.ball.actions')} />}
      >
        <SettingsCard divided={false} padded>
          <p role="status" className="text-sm text-muted-foreground">{t('settings.pageInteraction.ball.hoverDisabled')}</p>
        </SettingsCard>
      </SettingsEditorShell>
    );
  }

  return (
    <SettingsEditorShell
      className="page-interaction-settings text-sm"
      header={
        <SettingsHeader
          onBack={cancel}
          backDisabled={busy}
          title={custom ? t('settings.pageInteraction.actions.editCustom') : t('settings.pageInteraction.actions.editBuiltin')}
        />
      }
      footer={
        <>
          <span />
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" disabled={busy} onClick={cancel}>{t('common.cancel')}</Button>
            <Button size="sm" disabled={busy || !valid} onClick={save}>{t('common.save')}</Button>
          </div>
        </>
      }
    >
      <SettingsCard>
        <SettingsRow layout="stack" htmlFor="shortcut-label" title={t('settings.pageInteraction.actions.label')}>
          <Input id="shortcut-label" autoFocus={creating} disabled={busy} placeholder={defaultName || l('name')}
            value={a.name ?? defaultName} onChange={event => edit({ name: event.target.value })} />
        </SettingsRow>
        <div className="space-y-3 p-3.5">
          <ShortcutKeyField title={l('keys')} value={a.key || ''} change={key => edit({ key })}
            taken={key => keyInUse(draft, a.id, key)} />
          {a.id === 'translate' && <ShortcutKeyField title={l('switchMode')} value={draft.switchKey}
            change={switchKey => void change({ switchKey })}
            taken={key => key === a.key || draft.actions.some(item => item.id !== a.id && item.key === key)} />}
        </div>
      </SettingsCard>

      {(custom || defaultPrompt(a.id)) && (
        <SettingsCard divided={false}>
          <SettingsRow
            layout="stack"
            labelId={promptId}
            title={t('settings.pageInteraction.ball.promptLabel')}
            control={
              !custom ? (
                <button type="button" className="text-xs font-medium text-primary hover:underline" onClick={() => edit({ prompt: undefined })}>
                  {l('defaults')}
                </button>
              ) : undefined
            }
          >
            <div className="h-56 overflow-hidden rounded-[8px] border border-border">
              <CodeMirrorEditor language="markdown" isDark={isDark} labelledBy={promptId} placeholder={l('prompt')}
                value={a.prompt ?? defaultPrompt(a.id)} onChange={prompt => edit({ prompt: prompt === defaultPrompt(a.id) ? undefined : prompt })} />
            </div>
          </SettingsRow>
        </SettingsCard>
      )}

      {custom && (
        <SettingsCard>
          <div className="space-y-1.5 p-3.5">
            <Radios
              title={l('dest')}
              choices={[
                ['panel', l('panel')],
                ['popup', l('popup')],
              ]}
              value={a.popup ? 'popup' : 'panel'}
              change={(v) => edit({ popup: v === 'popup' })}
            />
            <p className="text-xs text-muted-foreground">{l(a.popup ? 'popupHint' : 'panelHint')}</p>
          </div>
          <div className="space-y-2.5 p-3.5">
            <div className={row}>
              <span className="text-sm font-medium">{l('icon')}</span>
              <Button
                variant="outline"
                aria-expanded={show}
                className="h-8 gap-2 rounded-[6px] px-2.5 font-normal"
                onClick={() => toggle(!show)}
              >
                <span className="text-primary">
                  <BallIcon action={a} />
                </span>
                {l('choose')}
                <ChevronDown className="size-3.5" />
              </Button>
            </div>
            {show && (
              <div className="space-y-2 pt-1">
                <Input
                  placeholder={l('search')}
                  aria-label={l('search')}
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
                <div className="flex flex-wrap gap-1 rounded-[8px] border border-border bg-muted/35 p-1.5">
                  {Object.entries(icons)
                    .filter(([k]) =>
                      (k + ' ' + t('settings.pageInteraction.ball.iconKeywords').split('|')[iconTags.indexOf(k)])
                        .toLowerCase()
                        .includes(query.trim().toLowerCase()),
                    )
                    .map(([k, Icon]) => (
                      <Button
                        key={k}
                        title={k}
                        aria-label={k}
                        aria-pressed={k === (a.icon ?? 'Zap')}
                        variant="ghost"
                        size="icon"
                        className="aria-pressed:bg-primary/10 aria-pressed:text-primary aria-pressed:ring-1 aria-pressed:ring-primary"
                        onClick={() => {
                          edit({ icon: k });
                          toggle(false);
                          search('');
                        }}
                      >
                        <Icon />
                      </Button>
                    ))}
                </div>
              </div>
            )}
          </div>
          <div className="p-3.5">
            <ModelField title={l('actionModel')} value={a.model} change={(model) => edit({ model })} />
          </div>
        </SettingsCard>
      )}

      {a.id === 'translate' && <Translation key={draft.service} ball={draft} update={change} />}
      {a.id === 'tabs' && <Grouping ball={draft} update={change} />}

      <SettingsGroup title={t('settings.pageInteraction.actions.pages')}>
        <SettingsCard divided={false} padded>
          <PageScopeEditor scope={a.scope} onChange={scope => edit({ scope })} />
        </SettingsCard>
      </SettingsGroup>
    </SettingsEditorShell>
  );
}

export function BallSettings({ ball, update, open, translationSummary }: Props & { open: OpenShortcut; translationSummary: string }) {
  const actions = ball.actions;
  const move = (id: string, target: string) =>
    void update(({ actions }) => {
      const item = actions.find((x) => x.id === id),
        at = actions.findIndex((x) => x.id === target);
      if (!item || at < 0 || target === id) return {};
      const order = actions.filter((x) => x !== item);
      order.splice(at, 0, item);
      return { actions: order };
    });
  function summary(action: Shortcut) {
    if (action.id === 'translate') return translationSummary;
    if (action.id === 'tabs') return l(ball.domain ? 'domain' : 'ai');
    if (isCustom(action.id)) return l(action.popup ? 'popup' : 'panel');
  }
  return (
    <SettingsGroup id="ball-actions" title={l('actions')}>
      <div className="space-y-2.5">
        <SettingsCard>
          <SettingsRow
            htmlFor="ball-hover-expand"
            title={l('hover')}
            control={<Switch id="ball-hover-expand" checked={ball.hover} onCheckedChange={hover => void update({ hover })} />}
          />
          <BallDelay ball={ball} update={update} />
        </SettingsCard>
        <fieldset key={ball.hover ? 'on' : 'off'} disabled={!ball.hover} inert={!ball.hover}
          className="min-w-0 space-y-2 disabled:opacity-50">
          <p className="px-1 text-xs text-muted-foreground">{l('drag')}</p>
          <ActionList list="ball" move={move} onEdit={open} onCreate={() => open('new')}
            actions={actions.map(action => ({
              id: action.id, label: actionTitle(action), enabled: action.enabled, shortcut: action.key,
              kind: isCustom(action.id) ? 'custom' : 'builtin',
              restricted: !isUnrestrictedPageScope(action.scope), summary: summary(action),
            }))}
            onToggle={(id, enabled) => void update(current => ({
              actions: current.actions.map(item => item.id === id ? { ...item, enabled } : item),
            }))}
            onDelete={id => void update(current => removeBallAction(current, id))} />
        </fieldset>
      </div>
    </SettingsGroup>
  );
}
function Translation({ ball: b, update: u }: Props) {
  const [secret, setSecret] = useState('');
  const cacheLabelId = useId();
  const unavailable = b.service === 'local' && !('Translator' in window);
  const restricted = isChineseEnglishOnly(b.service);
  const wrongTarget = restricted && !supportsDirection(b.service, b.sourceLanguage, b.language || getUiLanguage());
  return (
    <>
      <SettingsGroup
        id="ball-translation"
        title={l('translation')}
        action={
          <button type="button" className="text-xs font-medium text-primary hover:underline" onClick={() => void u({ sourceLanguage: '', language: '' })}>
            {l('resetLanguages')}
          </button>
        }
      >
        <SettingsCard divided={false} padded className="space-y-4">
          <div className={row}>
            <span className="font-medium">{l('service')}</span>
            <TranslationServicePicker value={b.service} onChange={(service) => void u({ service })} />
          </div>
          {b.service === 'model' && (
            <ModelField
              required
              title={l('transModel')}
              value={b.translationModel}
              change={(translationModel) =>
                void u({ translationModel, service: translationModel ? 'model' : 'chat' })
              }
            />
          )}
          {b.service === 'model' && !b.translationModel && (
            <p className="text-xs text-destructive" role="alert">{t('settings.pageInteraction.ball.modelRequired')}</p>
          )}
          {b.service === 'unavailable' ? (
            <p role="alert" className="text-xs text-destructive">{l('unavailable')}</p>
          ) : unavailable ? (
            <p role="alert" className="text-xs text-destructive">
              {l('unsupported')}
            </p>
          ) : b.service !== 'local' && (
            <p className="text-xs text-muted-foreground">
              {l('notice')} {isFreeService(b.service) && l('free')} {b.service === 'youdao' && l('queryNotice')}
            </p>
          )}
          {['chat', 'model', 'googleApi', 'azure'].includes(b.service) && (
            <div className="flex items-center justify-between gap-4 border-t border-border/70 pt-3.5">
              <div className="min-w-0 space-y-0.5">
                <Label htmlFor="pretranslate-page" className="text-sm font-medium">{l('paidFullPage')}</Label>
                <p id="pretranslate-page-hint" className="text-xs text-muted-foreground">{l('paidFullPageHint')}</p>
              </div>
              <Switch id="pretranslate-page" aria-describedby="pretranslate-page-hint" checked={b.paidFullPage}
                onCheckedChange={paidFullPage => void u({ paidFullPage })} />
            </div>
          )}
          {restricted && (
            <p role={wrongTarget ? 'alert' : undefined}
              className={wrongTarget ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
              {l('chineseEnglish')}
            </p>
          )}
          {['googleApi', 'azure'].includes(b.service) && (
            <div className="space-y-2 rounded-[8px] border border-border bg-muted/35 p-3">
              <label className="block space-y-1.5 text-xs font-medium">
                {l('api')}
                <Input
                  autoComplete="off"
                  type="password"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                />
              </label>
              {b.service === 'azure' && (
                <Input
                  placeholder={l('region')}
                  aria-label={l('region')}
                  defaultValue={b.region}
                  onBlur={(e) => void u({ region: e.target.value.trim() })}
                />
              )}
              <Button
                size="sm"
                disabled={!secret.trim()}
                onClick={() =>
                  void chrome.storage.session
                    .set({ ['ball-key-' + b.service]: secret.trim() })
                    .then(() => {
                      setSecret('');
                      toast.success(t('common.save'));
                    })
                    .catch(() => toast.error(l('failed')))
                }
              >
                {t('settings.pageInteraction.ball.saveKey')}
              </Button>
            </div>
          )}
          <div className={`${row} border-t border-border/70 pt-3.5`}>
            <span className="font-medium">{l('direction')}</span>
            <TranslationDirection ball={b} change={(field, value) => void u({ [field]: value })} />
          </div>
          <SelectField
            title={l('range')}
            value={b.whole ? 'whole' : 'main'}
            change={(v) => void u({ whole: v === 'whole' })}
          >
            <option value="main">{l('main')}</option>
            <option value="whole">{l('whole')}</option>
          </SelectField>
          <div className="flex flex-wrap gap-2 border-t border-border/70 pt-3.5">
            {(['both', 'only'] as const).map((v) => (
              <label
                key={v}
                className="flex min-w-32 flex-1 cursor-pointer items-start gap-2 rounded-[8px] border border-border bg-muted/35 p-3 transition-colors hover:bg-accent/60 has-[:checked]:border-primary has-[:checked]:bg-primary/10 has-[:checked]:ring-1 has-[:checked]:ring-primary/30"
              >
                <input
                  type="radio"
                  name="ball-reading"
                  className="mt-1 accent-primary"
                  checked={b.reading === v}
                  onChange={() => void u({ reading: v })}
                />
                <span className="font-medium">
                  {l(v)}
                  <small className="mt-0.5 block font-normal text-muted-foreground">{l(v === 'both' ? 'bothHint' : 'onlyHint')}</small>
                </span>
              </label>
            ))}
          </div>
          {b.reading === 'only' && (
            <div className="flex items-center justify-between gap-3">
              <div className="space-y-0.5">
                <label htmlFor="word-learning" className="font-medium">{l('wordLearning')}</label>
                <p id="word-learning-hint" className="text-xs text-muted-foreground">
                  {l('wordLearningHint')}
                </p>
              </div>
              <Switch
                id="word-learning"
                aria-describedby="word-learning-hint"
                checked={b.wordLearning}
                onCheckedChange={(wordLearning) => void u({ wordLearning })}
              />
            </div>
          )}
          <LearningSettings ball={b} update={u} modelField={(value, change) => (
            <ModelField required title={t('settings.pageInteraction.learning.choose')} value={value} change={change} />
          )} />
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup
        id="ball-cache"
        title={l('cache')}
        labelId={cacheLabelId}
        action={
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            onClick={() =>
              void chrome.runtime
                .sendMessage({ kind: 'ball-purge' })
                .then((ok) => (ok ? toast.success(l('cached')) : toast.error(l('failed'))))
                .catch(() => toast.error(l('failed')))
            }
          >
            {l('purge')}
          </Button>
        }
      >
        <SettingsCard>
          <div className="space-y-3 p-3.5">
            <Radios
              title=""
              labelId={cacheLabelId}
              choices={[
                ['page', l('page')],
                ['session', l('session')],
                ['local', l('persist')],
              ]}
              value={b.cache}
              change={(cache) => void u({ cache })}
            />
            {b.cache === 'local' && (
              <SelectField title={l('days')} value={String(b.days)} change={(v) => void u({ days: +v })}>
                {[1, 7, 30, 0].map((n) => (
                  <option key={n} value={n}>
                    {n ? n + ' ' + l('day') : l('forever')}
                  </option>
                ))}
              </SelectField>
            )}
          </div>
          <div className="p-3.5">
            <Radios
              title={l('refresh')}
              value={b.remember ? 'keep' : 'reset'}
              choices={[
                ['reset', l('reset')],
                ['keep', l('remember')],
              ]}
              change={(v) => void u({ remember: v === 'keep' })}
            />
          </div>
          <div className="space-y-3 p-3.5">
            <Toggle text={l('auto')} value={b.auto} change={(auto) => void u({ auto })} />
            {b.auto && <PagePatternsEditor patterns={b.sites} onChange={(sites) => void u({ sites })} />}
          </div>
        </SettingsCard>
      </SettingsGroup>
    </>
  );
}
function Grouping({ ball: b, update: u }: Props) {
  const groupLabelId = useId();
  return (
    <SettingsGroup id="ball-group" title={l('group')} labelId={groupLabelId}>
      <SettingsCard>
        <div className="space-y-2 p-3.5">
          <Radios
            title=""
            labelId={groupLabelId}
            choices={[
              ['ai', l('ai')],
              ['domain', l('domain')],
            ]}
            value={b.domain ? 'domain' : 'ai'}
            change={(v) => void u({ domain: v === 'domain' })}
          />
          <p className="text-xs text-muted-foreground">{l(b.domain ? 'offline' : 'privacy')}</p>
        </div>
        {!b.domain && (
          <div className="p-3.5">
            <ModelField
              title={l('groupModel')}
              value={b.groupingModel}
              change={(groupingModel) => void u({ groupingModel })}
            />
          </div>
        )}
        <p className="p-3.5 text-xs text-muted-foreground">{l('protect')}</p>
      </SettingsCard>
    </SettingsGroup>
  );
}
