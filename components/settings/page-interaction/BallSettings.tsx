import { useState, useId, type ReactNode } from 'react';
import { ActionMenu, ActionGrip, actionDropProps } from './ActionControls';
import { ChevronDown, ChevronRight, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { getUiLanguage, t } from '@/lib/i18n';
import { BallIcon, icons } from '@/components/common/BallIcon';
import { ModelSelector } from '@/components/chat/ModelSelector';
import { TaskSelect } from '@/components/tasks/TaskSelect';
import { Switch } from '@/components/ui/switch';
import { Slider } from '@/components/ui/slider';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { InlineRadioGroup } from '@/components/settings/InlineRadioGroup';
import { PageScopeEditor } from './PageScopeEditor';
import { LearningSettings } from './LearningSettings';
import { PagePatternsEditor } from './PagePatternsEditor';
import { useStorageItem } from '@/hooks/useStorageItem';
import { providerCredentials, customProviders, type ModelIdentity } from '@/lib/persistence/storage';
import { resolvePageScope } from '@/lib/page-actions/match';
import {
  services,
  serviceGroups,
  isFreeService,
  requiresChineseTarget,
  isSimplifiedChinese,
  isCustom,
  removeBallAction,
  shortcutKey,
  type BallOptions,
  type Shortcut,
} from '@/lib/page-actions/ball';
import { actionTitle, defaultPrompt, label as l } from '@/lib/page-actions/ball-labels';

type Props = {
  ball: BallOptions;
  update: (v: Partial<BallOptions> | ((b: BallOptions) => Partial<BallOptions>)) => Promise<void>;
};
const row = 'flex flex-wrap items-center justify-between gap-2';
const section = 'space-y-3 border-t pt-4 text-sm';
function jump(id: string) {
  const el = document.getElementById('ball-' + id);
  if (el instanceof HTMLDetailsElement) el.open = true;
  el?.scrollIntoView({ block: 'start' });
}
export function BallJump({ disabled }: { disabled: boolean }) {
  return (
    <TaskSelect
      disabled={disabled}
      aria-label={l('jump')}
      value=""
      onChange={(e) => jump(e.target.value)}
      className="library-filter-trigger disabled:opacity-50"
    >
      <option value="" disabled>
        {l('jump')}
      </option>
      <option value="appearance">{t('settings.pageInteraction.ball.appearance')}</option>
      {(['actions', 'translation', 'cache', 'group', 'keys', 'scope'] as const).map((id) => (
        <option key={id} value={id}>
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
export function BallDelay({ ball, update }: Props) {
  const [delay, set] = useState<number>();
  return (
    <>
      <div className={row}>
        {l('delay')}
        <span className="text-xs tabular-nums">{delay ?? ball.delay} ms</span>
      </div>
      <Slider
        min={0}
        max={1000}
        step={10}
        aria-label={l('delay')}
        value={[delay ?? ball.delay]}
        onValueChange={([v]) => set(v)}
        onValueCommit={([v]) =>
          void update({ delay: v }).finally(() => set((prev) => (prev === v ? undefined : prev)))
        }
      />
    </>
  );
}
function ModelField({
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
  sectionHeading = false,
  choices,
  value,
  change,
}: {
  title: string;
  sectionHeading?: boolean;
  choices: [T, string][];
  value: T;
  change: (v: T) => void;
}) {
  const id = useId();
  return (
    <div className="@container space-y-2">
      {sectionHeading ? (
        <h3 id={id} className="font-semibold">
          {title}
        </h3>
      ) : (
        <span id={id}>{title}</span>
      )}
      <InlineRadioGroup
        alignColumns
        value={value}
        labelId={id}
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
function Editor({
  action,
  save,
  cancel,
  creating = false,
}: {
  action: Shortcut;
  save: (a: Shortcut) => Promise<void>;
  cancel: () => void;
  creating?: boolean;
}) {
  const [a, set] = useState(action),
    [show, toggle] = useState(false),
    [query, search] = useState(''),
    [busy, wait] = useState(false);
  const custom = isCustom(a.id);
  const edit = (v: Partial<Shortcut>) => set((p) => ({ ...p, ...v }));
  const valid = !custom || !!(a.name?.trim() && a.prompt?.trim());
  return (
    <div className="space-y-3 p-3 text-sm">
      {custom && (
        <Input
          autoFocus={creating}
          aria-label={l('name')}
          placeholder={l('name')}
          value={a.name || ''}
          onChange={(e) => edit({ name: e.target.value })}
        />
      )}
      {(custom || defaultPrompt(a.id)) && (
        <>
          <Textarea
            aria-label={l('prompt')}
            placeholder={l('prompt')}
            value={a.prompt ?? defaultPrompt(a.id)}
            onChange={(e) => edit({ prompt: e.target.value })}
          />
          {!custom && (
            <div className={row}>
              <small>{l('chat')}</small>
              <Button variant="ghost" size="sm" onClick={() => edit({ prompt: undefined })}>
                {l('defaults')}
              </Button>
            </div>
          )}
        </>
      )}
      {custom && (
        <>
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
          <div className={row}>
            {l('icon')}
            <Button
              variant="outline"
              aria-expanded={show}
              className="h-[34px] gap-2 rounded-lg px-[11px] font-normal"
              onClick={() => toggle(!show)}
            >
              <span className="text-primary">
                <BallIcon action={a} />
              </span>
              {l('choose')}
              <ChevronDown />
            </Button>
          </div>
          {show && (
            <>
              <Input
                placeholder={l('search')}
                aria-label={l('search')}
                value={query}
                onChange={(e) => search(e.target.value)}
              />
              <div className="flex flex-wrap gap-1">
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
                      className="aria-pressed:text-primary aria-pressed:bg-primary/10 aria-pressed:ring-1 aria-pressed:ring-primary"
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
            </>
          )}
          <ModelField title={l('actionModel')} value={a.model} change={(model) => edit({ model })} />
        </>
      )}
      {(a.id === 'translate' || a.id === 'tabs') && (
        <Button variant="outline" onClick={() => jump(a.id === 'tabs' ? 'group' : 'translation')}>
          {l(a.id === 'tabs' ? 'group' : 'translation')}
        </Button>
      )}
      <details>
        <summary className="cursor-pointer mb-2">{l('rules')}</summary>
        <PageScopeEditor scope={a.scope} onChange={(scope) => edit({ scope })} />
      </details>
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={cancel}>
          {t('common.cancel')}
        </Button>
        <Button
          disabled={busy || !valid}
          onClick={() => {
            wait(true);
            void save({ ...a, name: a.name?.trim(), prompt: a.prompt?.trim() || undefined })
              .then(cancel)
              .catch(() => wait(false));
          }}
        >
          {creating ? l('save') : t('common.save')}
        </Button>
      </div>
    </div>
  );
}
function List({ ball, update }: Props) {
  const [edit, open] = useState(''),
    [draft, setDraft] = useState<Shortcut>();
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
  const modify = (a: Shortcut) =>
    update((current) => ({
      actions: current.actions.map((item) =>
        item.id === a.id ? { ...a, key: item.key, enabled: item.enabled } : item,
      ),
    }));
  const close = () => {
    open('');
    setDraft(undefined);
  };
  return (
    <section id="ball-actions" className={section}>
      <div className={row}>
        <h3 className="font-semibold">{l('actions')}</h3>
        <span className="text-xs text-muted-foreground">{l('drag')}</span>
      </div>
      <div className="divide-y rounded-xl border">
        {actions.map((a, index) => (
          <div key={a.id} {...actionDropProps('ball', a.id, move)}>
            <div className="flex items-center gap-2 pl-2 pr-1 py-2">
              <ActionGrip
                list="ball"
                id={a.id}
                label={actionTitle(a)}
                previous={actions[index - 1]?.id}
                next={actions[index + 1]?.id}
                move={move}
              />
              <BallIcon action={a} />
              <span className="min-w-0 flex-1 truncate" title={actionTitle(a)}>
                {actionTitle(a)}
              </span>

              <Button
                variant="ghost"
                size="icon"
                aria-label={t('common.edit') + ' ' + actionTitle(a)}
                aria-expanded={edit === a.id}
                onClick={() => {
                  close();
                  open(edit === a.id ? '' : a.id);
                }}
              >
                {edit === a.id ? <ChevronDown /> : <ChevronRight />}
              </Button>
              <Switch
                aria-label={actionTitle(a)}
                checked={a.enabled}
                onCheckedChange={(enabled) =>
                  void update((current) => ({
                    actions: current.actions.map((item) => (item.id === a.id ? { ...item, enabled } : item)),
                  }))
                }
              />
              <ActionMenu
                label={actionTitle(a)}
                onEdit={() => {
                  close();
                  open(a.id);
                }}
                onDelete={
                  isCustom(a.id)
                    ? () => {
                        if (edit === a.id) close();
                        void update((current) => removeBallAction(current, a.id));
                      }
                    : undefined
                }
              />
            </div>
            {edit === a.id && (
              <Editor
                action={a}
                save={(next) => modify({ ...next, enabled: a.enabled, key: a.key })}
                cancel={close}
              />
            )}
          </div>
        ))}
      </div>
      <Button
        variant="ghost"
        disabled={!!draft}
        onClick={() => {
          open('');
          setDraft({
            id: 'custom:' + crypto.randomUUID(),
            enabled: true,
            scope: resolvePageScope(undefined),
            icon: 'Zap',
          });
        }}
      >
        <Plus />
        {l('add')}
      </Button>
      {draft && (
        <Editor
          creating
          action={draft}
          save={(a) => update((current) => ({ actions: [...current.actions, a] }))}
          cancel={close}
        />
      )}
    </section>
  );
}
function Translation({ ball: b, update: u }: Props) {
  const [secret, setSecret] = useState('');
  const unavailable = b.service === 'local' && !('Translator' in window);
  const restricted = requiresChineseTarget(b.service);
  const wrongTarget = restricted && !isSimplifiedChinese(b.language || getUiLanguage());
  return (
    <>
      <section className={section} id="ball-translation">
        <h3 className="font-semibold">{l('translation')}</h3>
        <SelectField
          title={l('service')}
          value={b.service}
          change={(value) => {
            const service = services.find((s) => s === value);
            if (service) void u({ service });
          }}
        >
          {b.service === 'unavailable' && <option disabled value="unavailable">{l('unavailable')}</option>}
          {Object.entries(serviceGroups).map(([group, options]) => (
            <optgroup key={group} label={l(group as keyof typeof serviceGroups)}>
              {options.map((s) => <option key={s} value={s}>{l(s)}</option>)}
            </optgroup>
          ))}
        </SelectField>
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
          <Toggle text={l('paidFullPage')} value={b.paidFullPage}
            change={(paidFullPage) => void u({ paidFullPage })} />
        )}
        {restricted && (
          <p role={wrongTarget ? 'alert' : undefined}
            className={wrongTarget ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
            {l('englishToChinese')}
          </p>
        )}
        {['googleApi', 'azure'].includes(b.service) && (
          <div className="space-y-2">
            <label>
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
              {t('common.save')}
            </Button>
          </div>
        )}
        <SelectField
          title={l('range')}
          value={b.whole ? 'whole' : 'main'}
          change={(v) => void u({ whole: v === 'whole' })}
        >
          <option value="main">{l('main')}</option>
          <option value="whole">{l('whole')}</option>
        </SelectField>
        <SelectField title={l('target')} value={b.language} change={(language) => void u({ language })}>
          <option value="">{l('follow')}</option>
          {Object.entries({
            ...Object.fromEntries(
              ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru', 'pt'].map((k) => [
                k,
                new Intl.DisplayNames([k], { type: 'language' }).of(k),
              ]),
            ),
          }).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </SelectField>
        <div className="flex flex-wrap gap-2 border-t pt-4">
          {(['both', 'only'] as const).map((v) => (
            <label
              key={v}
              className="flex flex-1 min-w-32 items-start gap-2 rounded-xl border p-3 has-[:checked]:border-primary has-[:checked]:bg-primary/5"
            >
              <input
                type="radio"
                name="ball-reading"
                className="mt-1 accent-primary"
                checked={b.reading === v}
                onChange={() => void u({ reading: v })}
              />
              <span>
                {l(v)}
                <small className="block text-muted-foreground">{l(v === 'both' ? 'bothHint' : 'onlyHint')}</small>
              </span>
            </label>
          ))}
        </div>
        {b.reading === 'only' && (
          <div className="flex items-center justify-between gap-3">
            <div>
              <label htmlFor="word-learning">{l('wordLearning')}</label>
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
      </section>
      <section id="ball-cache" className={section}>
        <div className={row}>
          <h3 className="font-semibold">{l('cache')}</h3>
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void chrome.runtime
                .sendMessage({ kind: 'ball-purge' })
                .then((ok) => (ok ? toast.success(l('cached')) : toast.error(l('failed'))))
            }
          >
            {l('purge')}
          </Button>
        </div>
        <Radios
          title=""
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
        <Radios
          title={l('refresh')}
          value={b.remember ? 'keep' : 'reset'}
          choices={[
            ['reset', l('reset')],
            ['keep', l('remember')],
          ]}
          change={(v) => void u({ remember: v === 'keep' })}
        />
        <Toggle text={l('auto')} value={b.auto} change={(auto) => void u({ auto })} />
        {b.auto && <PagePatternsEditor patterns={b.sites} onChange={(sites) => void u({ sites })} />}
      </section>
    </>
  );
}
function Keys({ ball, update }: Props) {
  return (
    <details id="ball-keys" className={section}>
      <summary className="cursor-pointer font-semibold">{l('keys')}</summary>
      {[
        ...ball.actions,
        {
          id: 'mode',
          name: l('switchMode'),
          key: ball.switchKey,
          enabled: true,
          scope: resolvePageScope(undefined),
        },
      ].map((a) => (
        <label key={a.id} className={row}>
          {actionTitle(a)}
          <Input
            className="w-44"
            readOnly
            placeholder={l('unset')}
            value={a.key || ''}
            onKeyDown={(e) => {
              if (['Tab', 'Escape', 'Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
              e.preventDefault();
              const clear = ['Delete', 'Backspace'].includes(e.key);
              const key = clear ? '' : shortcutKey(e);
              if (
                !clear &&
                (!key ||
                  /^(Ctrl|Meta)\+(Shift\+)?[TWNLPRQHSFKDUJ]$/.test(key) ||
                  ball.actions.some((x) => x.id !== a.id && x.key === key) ||
                  (a.id !== 'mode' && key === ball.switchKey))
              )
                return void toast.error(l('conflict'));
              void update((current) =>
                a.id === 'mode'
                  ? { switchKey: key }
                  : { actions: current.actions.map((x) => (x.id === a.id ? { ...x, key } : x)) },
              );
            }}
          />
        </label>
      ))}
    </details>
  );
}
export function BallSettings(props: Props) {
  const { ball: b, update: u } = props;
  return (
    <>
      <Toggle text={l('fullscreen')} value={b.fullscreen} change={(fullscreen) => void u({ fullscreen })} />
      <List {...props} />
      <Translation key={b.service} {...props} />
      <section className={section} id="ball-group">
        <Radios
          sectionHeading
          title={l('group')}
          choices={[
            ['ai', l('ai')],
            ['domain', l('domain')],
          ]}
          value={b.domain ? 'domain' : 'ai'}
          change={(v) => void u({ domain: v === 'domain' })}
        />
        <p className="text-xs text-muted-foreground">{l(b.domain ? 'offline' : 'privacy')}</p>
        {!b.domain && (
          <ModelField
            title={l('groupModel')}
            value={b.groupingModel}
            change={(groupingModel) => void u({ groupingModel })}
          />
        )}
        <p className="text-xs text-muted-foreground">{l('protect')}</p>
      </section>
      <Keys {...props} />
    </>
  );
}
