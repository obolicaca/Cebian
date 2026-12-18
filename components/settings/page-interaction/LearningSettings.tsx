import { useState, type ReactNode } from 'react';
import { Check, Plus } from 'lucide-react';
import { getUiLanguage, t } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { TaskSelect } from '@/components/tasks/TaskSelect';
import { SettingsValueBadge } from '@/components/settings/SettingsPrimitives';
import { hasWordLists, grades, resolveLearning, wordStyle, wordTypes, type Learning } from '@/lib/page-actions/learning';
import { styleNames, translationStyles } from '@/lib/page-actions/translation-style';
import { label as l } from '@/lib/page-actions/ball-labels';
import type { BallOptions } from '@/lib/page-actions/ball';
import type { ModelIdentity } from '@/lib/persistence/storage';

const m = (key: string) => t(`settings.pageInteraction.learning.${key}` as Parameters<typeof t>[0]);
const row = 'flex flex-wrap items-center justify-between gap-2';
const levels = (grade: string) =>
  grade === 'CET4'
    ? m('four')
    : grade === 'CET6'
      ? m('six')
      : /^N\d$/.test(grade)
        ? 'JLPT ' + grade
        : /^[A-Z]+[1-2]?$/.test(grade)
          ? grade
          : m(grade);
const domains = ['auto', 'general', 'business', 'computing', 'academic', 'custom'];
type Change = (value: Partial<Learning>) => void;
type Props = {
  ball: BallOptions;
  update: (v: Partial<BallOptions> | ((b: BallOptions) => Partial<BallOptions>)) => Promise<void>;
  modelField: (value: ModelIdentity | undefined, select: (value?: ModelIdentity) => void) => ReactNode;
};

const markColors = [
  ['orangeInk', '#ea580c'],
  ['roseInk', '#d64f74'],
  ['purpleInk', '#8056ca'],
  ['blueInk', '#2877d2'],
  ['greenInk', '#148579'],
] as const;

function MarkColor({ value, change }: { value: string; change: (color: string) => void }) {
  const current = value.toLowerCase() || markColors[0][1];
  const custom = !markColors.some(([, hex]) => hex === current);
  const dot = 'grid size-[21px] place-items-center rounded-full transition-transform hover:scale-110';
  return (
    <div className={row}>
      {m('ink')}
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
        <div role="group" aria-label={m('ink')} className="flex flex-wrap items-center gap-1.5">
          {markColors.map(([name, hex]) => {
            const followsTheme = !value && current === hex;
            return (
              <button
                key={hex}
                type="button"
                title={m(name)}
                aria-label={m(name)}
                aria-pressed={current === hex}
                className="grid size-6 cursor-pointer place-items-center rounded-full focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => change(hex)}
              >
                <span
                  className={`${dot} ${followsTheme ? 'text-primary-foreground' : 'text-white'}`}
                  style={{ backgroundColor: followsTheme ? 'var(--primary)' : hex }}
                >
                  {current === hex && <Check size={15} aria-hidden />}
                </span>
              </button>
            );
          })}
          <label
            className="relative grid size-6 cursor-pointer place-items-center rounded-full focus-within:ring-2 focus-within:ring-ring"
            title={m('customInk')}
          >
            <span
              className={`${dot} text-white`}
              style={{
                background: custom ? current : 'conic-gradient(#fa5550,#ffa836,#68be62,#3397fa,#9f58ea,#fa5550)',
              }}
            >
              {custom ? (
                <Check size={15} aria-hidden style={{ mixBlendMode: 'difference' }} />
              ) : (
                <Plus size={15} aria-hidden />
              )}
            </span>
            <input
              className="absolute inset-0 size-full cursor-pointer opacity-0"
              aria-label={m('customInk')}
              type="color"
              value={current}
              onChange={(e) => change(e.target.value)}
            />
          </label>
        </div>
        <Button type="button" size="sm" variant="ghost" disabled={!value} onClick={() => change('')}>
          {m('theme')}
        </Button>
      </div>
    </div>
  );
}

function Range({
  title,
  value,
  min,
  max,
  step,
  unit,
  change,
}: {
  title: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  change: (n: number) => void;
}) {
  const [temp, set] = useState<number>();
  return (
    <div className="space-y-2">
      <div className={row}>
        <span>{title}</span>
        <output>
          <SettingsValueBadge ariaHidden={false}>
            {+(temp ?? value).toFixed(2)}
            {unit}
          </SettingsValueBadge>
        </output>
      </div>
      <Slider
        aria-label={title}
        min={min}
        max={max}
        step={step}
        value={[temp ?? value]}
        onValueChange={([n]) => {
          set(n);
        }}
        onValueCommit={([n]) => {
          change(n);
          set(undefined);
        }}
      />
    </div>
  );
}

function choice<T extends string>(
  title: string,
  value: T,
  options: readonly T[],
  change: (v: T) => void,
  label: (value: T) => string = m,
) {
  return (
    <label className={row}>
      {title}
      <TaskSelect
        className="library-filter-trigger"
        value={value}
        onChange={(e) => change(e.target.value as T)}
      >
        {options.map((v) => (
          <option value={v} key={v}>
            {label(v)}
          </option>
        ))}
      </TaskSelect>
    </label>
  );
}

function Advanced({ a, change }: { a: Learning; change: Change }) {
  const g = grades(a.lang);
  const custom = !domains.includes(a.domain) || a.domain === 'custom';
  const checks = (field: 'extra' | 'types', values: readonly string[]) => (
    <fieldset className="space-y-2">
      <legend>{m(field)}</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {values.map((v) => {
          const selected = a[field].includes(v);
          return (
            <label key={v} className="flex items-center gap-2">
              <input
                className="accent-primary"
                type="checkbox"
                checked={selected}
                disabled={field === 'types' && selected && a.types.length === 1}
                onChange={() =>
                  change({ [field]: selected ? a[field].filter((x) => x !== v) : [...a[field], v] })
                }
              />
              {field === 'types' ? m(v) : levels(v)}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
  return (
    <details className="space-y-3">
      <summary className="cursor-pointer">{m('more')}</summary>
      {choice(m('form'), a.form, ['direct', 'both', 'reverse'], (form) => change({ form }))}
      {choice(m('repeat'), a.repeat, ['first', 'always', 'once', 'alternate'], (repeat) =>
        change({ repeat }),
      )}
      {hasWordLists(a.lang) && choice(m('strategy'), a.strategy, ['smart', 'prefer', 'strict'], (strategy) =>
        change({ strategy, main: a.main === 'auto' ? (a.level === 'auto' ? g[0] : a.level) : a.main }),
      )}
      {a.strategy !== 'smart' && (
        <>
          {choice(m('main'), a.main, g, (main) => change({ main }), levels)}
          <p className="text-xs text-muted-foreground">{m('sampleLists')}</p>
          {checks(
            'extra',
            g.filter((v) => v !== a.main),
          )}
        </>
      )}
      {checks('types', wordTypes)}
      {choice(m('domain'), custom ? 'custom' : a.domain, domains, (domain) =>
        change({ domain: domain === 'custom' ? '' : domain }),
      )}
      {custom && (
        <Input
          aria-label={m('custom')}
          maxLength={80}
          defaultValue={a.domain}
          placeholder={m('custom')}
          onBlur={(e) => change({ domain: e.target.value.trim() })}
        />
      )}
      {choice(m('scope'), a.scope, ['body', 'all'], (scope) => change({ scope }))}
      {choice(m('trigger'), a.trigger, ['pin', 'hover', 'click'], (trigger) => change({ trigger }))}
      {a.trigger !== 'click' && (
        <Range
          title={m('delay')}
          value={a.delay}
          min={0}
          max={1000}
          step={50}
          unit=" ms"
          change={(delay) => change({ delay })}
        />
      )}
      <Range
        title={m('speed')}
        value={a.speed}
        min={0.5}
        max={1.5}
        step={0.1}
        unit="×"
        change={(speed) => change({ speed })}
      />
      {a.trigger !== 'click' && (
        <label className={row}>
          {m('speak')}
          <Switch checked={a.auto} onCheckedChange={(auto) => change({ auto })} />
        </label>
      )}
    </details>
  );
}

function Practice({ a }: { a: Learning }) {
  const [active, set] = useState(-1);
  const hard = grades(a.lang).indexOf(a.level) >= 3;
  const samples: Record<string, string> = {
    zh: m('chinese'),
    ar: 'فضوليون|القراء|غالبًا|يلاحظون|صغيرة|تفاصيل|و|يكتشفون|جديدة|أفكارًا',
    vi: 'tò mò|độc giả|thường|nhận thấy|nhỏ|chi tiết|và|khám phá|mới|ý tưởng',
    th: 'ขี้สงสัย|ผู้อ่าน|มักจะ|สังเกต|เล็กๆ|รายละเอียด|และ|ค้นพบ|ใหม่|แนวคิด',
    nl: 'Nieuwsgierige|lezers|vaak|merken|kleine|details|en|ontdekken|nieuwe|ideeën',
    id: 'ingin tahu|pembaca|sering|memperhatikan|kecil|detail|dan|menemukan|baru|ide',
    en: 'Curious|readers|often|notice|small|details|and|discover|new|ideas',
    ja: m('japanese'),
    ko: '호기심 많은|독자들|자주|알아차리다|작은|세부 사항|그리고|발견하다|새로운|생각',
    fr: 'curieux|lecteurs|souvent|remarquent|petits|détails|et|découvrent|nouvelles|idées',
    de: 'Neugierige|Leser|oft|bemerken|kleine|Details|und|entdecken|neue|Ideen',
    es: 'curiosos|lectores|a menudo|notan|pequeños|detalles|y|descubren|nuevas|ideas',
    it: 'curiosi|lettori|spesso|notano|piccoli|dettagli|e|scoprono|nuove|idee',
    pt: 'curiosos|leitores|frequentemente|notam|pequenos|detalhes|e|descobrem|novas|ideias',
    ru: 'Любознательные|читатели|часто|замечают|мелкие|детали|и|открывают|новые|идеи',
  };
  const terms = samples[a.lang].split('|');
  if (a.density === 100) {
    const sentences: Record<string, string> = {
      zh: m('chineseSource'),
      ar: 'غالبًا ما يلاحظ القراء الفضوليون تفاصيل صغيرة ويكتشفون أفكارًا جديدة.',
      vi: 'Độc giả tò mò thường nhận thấy những chi tiết nhỏ và khám phá những ý tưởng mới.',
      th: 'ผู้อ่านที่ขี้สงสัยมักจะสังเกตเห็นรายละเอียดเล็กๆ และค้นพบแนวคิดใหม่ๆ',
      nl: 'Nieuwsgierige lezers merken vaak kleine details op en ontdekken nieuwe ideeën.',
      id: 'Pembaca yang ingin tahu sering memperhatikan detail kecil dan menemukan ide baru.',
      ja: m('japaneseSource'),
      ko: '호기심 많은 독자들은 작은 세부 사항을 자주 알아차리고 새로운 생각을 발견합니다.',
      fr: 'Les lecteurs curieux remarquent souvent de petits détails et découvrent de nouvelles idées.',
      de: 'Neugierige Leser bemerken oft kleine Details und entdecken neue Ideen.',
      es: 'Los lectores curiosos a menudo notan pequeños detalles y descubren nuevas ideas.',
      it: 'I lettori curiosi spesso notano piccoli dettagli e scoprono nuove idee.',
      pt: 'Os leitores curiosos frequentemente notam pequenos detalhes e descobrem novas ideias.',
    };
    return <>{sentences[a.lang] ?? terms.join(' ') + '.'}</>;
  }
  const meanings = m('meanings').split('|');
  const lines = t('settings.pageInteraction.learning.example').split(/(\d)/);
  const ranked = hard ? [7, 0, 5, 3, 9, 4, 1, 8, 2, 6] : [3, 5, 7, 9, 0, 4, 1, 8, 2, 6];
  const chosen = ranked.slice(0, Math.round(a.density * terms.length / 100));
  return (
    <>
      {lines.map((chunk, i) => {
        if (!/^\d$/.test(chunk)) return chunk;
        const n = +chunk;
        const gloss = meanings[n];
        if (!chosen.includes(n)) return gloss;
        const term = terms[n];
        const suffix = a.form === 'both' || (a.form === 'direct' && a.repeat === 'first');
        return (
          <span key={i}>
            {a.lang !== 'ja' && !lines[i - 1] && chosen.includes(n - 1) && ' '}
            {a.form === 'reverse' && active !== i ? gloss + '（' : ''}
            <button
              type="button"
              title={gloss}
              style={wordStyle(a, 'var(--primary)')}
              onClick={() => set(active === i ? -1 : i)}
              onBlur={() => set(-1)}
            >
              {active === i ? gloss : term}
            </button>
            {active !== i && a.form === 'reverse' && '）'}
            {active !== i && a.form !== 'reverse' && suffix && (
              <span className="text-[0.9em] text-muted-foreground">（{gloss}）</span>
            )}
          </span>
        );
      })}
    </>
  );
}

export function LearningSettings({ ball: b, update, modelField }: Props) {
  const a = b.learning;
  const enabled = b.reading === 'only' && b.wordLearning;
  const [density, setDensity] = useState<number>();
  const change: Change = (patch) =>
    void update((current) => ({ learning: resolveLearning({ ...current.learning, ...patch }) }));
  const missing =
    a.model === 'follow'
      ? b.service !== 'chat' && (b.service !== 'model' || !b.translationModel)
      : a.model === 'model' && !a.independent;
  const conflict = !!b.sourceLanguage && (b.language || getUiLanguage()).split('-')[0] === a.lang;
  return (
    <div className="space-y-3">
      {enabled && (
        <>
          {conflict && (
            <p role="alert" className="text-xs text-destructive">
              {m('same')}
            </p>
          )}
          {choice(m('level'), a.level, ['auto', ...grades(a.lang)], (level) => change({ level }), levels)}
          <div className="space-y-2.5">
            <div className={row}>
              <span>{m('density')}</span>
              <span className="text-xs text-muted-foreground">{m('densityHint')}</span>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <div className="flex rounded-[7px] border border-border bg-muted/80 p-0.5" role="group" aria-label={m('density')}>
                {['light', 'medium', 'high'].map((k, i) => {
                  const value = (i + 1) * 10;
                  const selected = (density ?? a.density) === value;
                  return (
                    <Button key={k} type="button" size="sm" variant="ghost" aria-pressed={selected}
                      className={selected ? 'h-7 rounded-[5px] bg-card text-foreground shadow-xs' : 'h-7 rounded-[5px] text-muted-foreground'}
                      onClick={() => change({ density: value })}>
                      {m(k)}
                    </Button>
                  );
                })}
              </div>
              <div className="flex min-w-32 flex-1 items-center gap-3">
                <Slider min={0} max={100} step={1} aria-label={m('density')}
                  aria-valuetext={(density ?? a.density) + '%'}
                  className="min-w-0 flex-1"
                  value={[density ?? a.density]}
                  onValueChange={([n]) => setDensity(n)}
                  onValueCommit={([n]) => {
                    change({ density: n });
                    setDensity(undefined);
                  }}
                />
                <output>
                  <SettingsValueBadge ariaHidden={false}>{density ?? a.density}%</SettingsValueBadge>
                </output>
              </div>
            </div>
          </div>
          {choice(
            m('style'),
            a.style,
            ['dash', 'bold', 'color', 'marker', 'background', 'plain'],
            (style) => change({ style }),
            (v) => m(v === 'dash' ? 'dashedBold' : v),
          )}
          {a.style !== 'plain' && a.style !== 'bold' && (
            <MarkColor value={a.color} change={(color) => change({ color })} />
          )}
          {choice(
            m('model'),
            a.model,
            ['follow', 'chat', 'model'],
            (model) => change({ model, authorized: false }),
            (v) => (v === 'follow' ? m(v) : l(v)),
          )}
          {a.model === 'model' &&
            modelField(a.independent, (independent) => change({ independent, authorized: false }))}
          {missing ? (
            <p role="alert" className="text-xs text-destructive">
              {m('required')}
            </p>
          ) : (
            a.model !== 'follow' && (
              <label className="flex items-center gap-3 text-xs">
                <input
                  className="accent-primary"
                  type="checkbox"
                  checked={a.authorized}
                  onChange={(e) => change({ authorized: e.target.checked })}
                />
                {m('authorize')}
              </label>
            )
          )}
          <Advanced a={a} change={change} />
        </>
      )}
      <h3 className="font-semibold">{m(enabled ? 'learnPreview' : 'section')}</h3>
      {!enabled && (
        <div className={row}>
          <div>
            {m('picker')}
            <p className="text-xs text-muted-foreground">{m(b.reading === 'both' ? 'hint' : 'disabled')}</p>
          </div>
          <TaskSelect
            className="library-filter-trigger disabled:opacity-50"
            aria-label={m('picker')}
            disabled={b.reading === 'only'}
            value={b.translationStyle}
            onChange={(e) => void update({ translationStyle: styleNames.find((v) => v === e.target.value) })}
          >
            {styleNames.map((s) => (
              <option value={s} key={s}>
                {m(s)}
              </option>
            ))}
          </TaskSelect>
        </div>
      )}
      {b.reading === 'both' && (
        <MarkColor value={b.translationColor} change={(translationColor) => void update({ translationColor })} />
      )}
      <div className="rounded-[10px] border border-border bg-muted/40 px-4 pt-4">
        <div className="mx-auto max-w-2xl space-y-3 rounded-t-[8px] border border-b-0 border-border/70 bg-background p-4 leading-7 shadow-xs">
          <div className="text-xs text-muted-foreground">{m('preview')}</div>
          {b.reading === 'both' && <p>{m('source')}</p>}
          {enabled && !conflict ? (
            <p>
              <Practice a={{ ...a, density: density ?? a.density }} />
            </p>
          ) : (
            <p style={b.reading === 'both' ? translationStyles(b.translationColor || 'var(--primary)')[b.translationStyle] : undefined}>
              {m('translation')}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
