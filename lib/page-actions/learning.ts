import { themeInk, validInk } from './translation-style';
import type { ModelIdentity } from '@/lib/persistence/storage';

export interface Learning {
  lang: string;
  level: string;
  density: number;
  style: 'dash' | 'bold' | 'color' | 'marker' | 'background' | 'plain';
  color: string;
  form: 'direct' | 'both' | 'reverse';
  repeat: 'first' | 'always' | 'once' | 'alternate';
  strategy: 'smart' | 'prefer' | 'strict';
  main: string;
  extra: string[];
  types: string[];
  domain: string;
  scope: 'body' | 'all';
  trigger: 'hover' | 'click' | 'pin';
  delay: number;
  speed: number;
  auto: boolean;
  model: 'follow' | 'chat' | 'model';
  independent?: ModelIdentity;
  authorized: boolean;
}
export interface Candidate {
  part: number;
  start: number;
  end: number;
  text: string;
  word: string;
  lemma: string;
  meaning: string;
  sense: string;
  type: string;
  ipa?: string;
  pos?: string;
}
export interface Learned {
  parts: string[];
  candidates: Candidate[];
  total: number;
}

export const translationLanguages = [
  'en', 'zh-CN', 'zh-TW', 'zh-HK', 'ja', 'ko', 'es', 'de', 'fr', 'ru', 'pt', 'it', 'ar', 'vi', 'th', 'nl', 'id',
] as const;
const learningLanguages = translationLanguages.map(code => code.split('-')[0]);
export const hasWordLists = (lang: string) => lang === 'en' || lang === 'ja';
export const grades = (lang: string) =>
  lang === 'ja'
    ? ['N5', 'N4', 'N3', 'N2', 'N1']
    : lang !== 'en' ? ['A1', 'A2', 'B1', 'B2', 'C1', 'C2']
    : ['junior', 'senior', 'CET4', 'CET6', 'postgraduate', 'IELTS', 'TOEFL', 'GRE', 'specialist'];
export const wordTypes = ['word', 'phrase', 'collocation', 'term'] as const;

export function resolveLearning(raw: Partial<Learning> = {}, source = ''): Learning {
  const base = source.split('-')[0];
  const r: Partial<Learning> = base && base !== raw?.lang
    ? { ...raw, lang: base, level: 'auto', strategy: 'smart', main: 'auto', extra: [] }
    : raw ?? {};
  const pick = <T extends string>(v: unknown, ...choices: T[]): T =>
    choices.find((c) => c === v) ?? choices[0];
  const number = (v: unknown, min: number, max: number, step: number, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.max(min, Math.min(max, Math.round(v / step) * step))
      : fallback;
  const lang = pick(r.lang, ...learningLanguages);
  const levels = grades(lang);
  const types = wordTypes.filter((t) => Array.isArray(r.types) && r.types.includes(t));
  const strategy = hasWordLists(lang) ? pick(r.strategy, 'smart', 'prefer', 'strict') : 'smart';
  const main = pick(r.main, strategy === 'smart' ? 'auto' : levels[0], ...levels);
  const m = r.independent;
  const independent =
    typeof m?.provider === 'string' && m.provider && typeof m.modelId === 'string' && m.modelId
      ? { provider: m.provider, modelId: m.modelId }
      : undefined;
  return {
    lang,
    level: pick(r.level, 'auto', ...levels),
    density: number(r.density, 0, 100, 1, 20),
    style: pick(r.style, 'dash', 'bold', 'color', 'marker', 'background', 'plain'),
    color: validInk(r.color),
    form: pick(r.form, 'direct', 'both', 'reverse'),
    repeat: pick(r.repeat, 'first', 'always', 'once', 'alternate'),
    strategy,
    main,
    extra: levels.filter((x) => x !== main && Array.isArray(r.extra) && r.extra.includes(x)),
    types: types.length ? types : wordTypes.slice(0, 3),
    domain: typeof r.domain === 'string' ? r.domain.slice(0, 80) : 'auto',
    scope: pick(r.scope, 'body', 'all'),
    trigger: pick(r.trigger, 'pin', 'hover', 'click'),
    delay: number(r.delay, 0, 1000, 1, 300),
    speed: number(r.speed, 0.5, 1.5, 0.05, 1),
    auto: r.auto === true,
    model: pick(r.model, 'follow', 'chat', 'model'),
    independent,
    authorized: r.authorized === true,
  };
}

export function wordStyle(opts: Learning, theme = themeInk) {
  const ink = opts.color || theme;
  const tint = (percent: number) => `color-mix(in srgb, ${ink} ${percent}%, transparent)`;
  switch (opts.style) {
    case 'dash':
      return {
        textDecoration: 'underline dashed ' + ink + ' 1px',
        textUnderlineOffset: '.22em',
        fontWeight: 600,
      };
    case 'bold':
      return { fontWeight: 700 };
    case 'color':
      return { color: ink };
    case 'marker':
      return { background: `linear-gradient(transparent 55%, ${tint(40)} 55%)` };
    case 'background':
      return { color: ink, backgroundColor: tint(13), paddingInline: '.15em', borderRadius: '.2em', lineHeight: '1.3', marginInline: '.14em', boxDecorationBreak: 'clone' as const };
    case 'plain':
      return {};
  }
}
