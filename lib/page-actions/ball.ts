import type { ModelIdentity } from '@/lib/persistence/storage';
import { resolveLearning, type Learning } from './learning';
import { styleNames, validInk, type TranslationStyle } from './translation-style';
import { matchesPageScope, resolvePageScope, type PageScope } from './match';

export const builtin = ['summary', 'translate', 'extract', 'tabs'] as const;
export const services = ['chat', 'model', 'local', 'google', 'microsoft', 'googleApi', 'azure'] as const;
export type Service = (typeof services)[number];
export type Reading = 'both' | 'only';
export interface Shortcut {
  id: string;
  enabled: boolean;
  scope: PageScope;
  name?: string;
  prompt?: string;
  icon?: string;
  popup?: boolean;
  model?: ModelIdentity;
  key?: string;
}
export interface BallOptions {
  hover: boolean;
  delay: number;
  fullscreen: boolean;
  actions: Shortcut[];
  switchKey: string;
  service: Service;
  language: string;
  reading: Reading;
  wordLearning: boolean;
  learning: Learning;
  translationStyle: TranslationStyle;
  translationColor: string;
  whole: boolean;
  translationModel?: ModelIdentity;
  cache: 'page' | 'session' | 'local';
  days: number;
  remember: boolean;
  auto: boolean;
  sites: string[];
  domain: boolean;
  groupingModel?: ModelIdentity;
  region: string;
}
export function isCustom(id: string) {
  return id.startsWith('custom:');
}
export function resolveBall(raw: Partial<BallOptions> = {}): BallOptions {
  raw = raw ?? {};
  const string = (value: unknown) => (typeof value === 'string' ? value : '');
  const model = (value?: ModelIdentity) =>
    string(value?.provider) && string(value?.modelId) ? value : undefined;
  const actions: Shortcut[] = [];
  const ids = new Set<string>();
  for (const a of [
    ...(Array.isArray(raw?.actions) ? raw.actions : []),
    ...builtin.map((id) => ({ id })),
  ] as Shortcut[]) {
    if (!a || typeof a.id !== 'string' || ids.has(a.id)) continue;
    if (
      !builtin.some((id) => id === a.id) &&
      !(isCustom(a.id) && string(a.name).trim() && string(a.prompt).trim())
    )
      continue;
    ids.add(a.id);
    const custom = isCustom(a.id);
    const malformed =
      a.scope &&
      [a.scope.include, a.scope.exclude].some(
        (list) => list !== undefined && (!Array.isArray(list) || list.some((x) => typeof x !== 'string')),
      );
    actions.push({
      id: a.id,
      enabled: !malformed && a.enabled !== false,
      scope: resolvePageScope(malformed ? undefined : a.scope),
      key: string(a.key),
      prompt: string(a.prompt) || undefined,
      ...(custom
        ? {
            name: string(a.name),
            popup: a.popup === true,
            model: model(a.model),
            icon: string(a.icon) || 'Zap',
          }
        : {}),
    });
  }
  return {
    hover: raw.hover !== false,
    fullscreen: raw.fullscreen !== false,
    delay: Number.isFinite(raw.delay) ? Math.max(0, Math.min(1000, raw.delay!)) : 200,
    actions,
    switchKey: string(raw.switchKey),
    service: services.find((s) => s === raw.service) ?? 'chat',
    language: string(raw.language),
    reading: raw.reading === 'only' ? 'only' : 'both',
    wordLearning: raw.wordLearning === true,
    learning: resolveLearning(raw.learning),
    translationColor: validInk(raw.translationColor),
    translationStyle: styleNames.find((style) => style === raw.translationStyle) ?? 'plain',
    whole: raw.whole === true,
    cache: raw.cache === 'local' || raw.cache === 'page' ? raw.cache : 'session',
    days: [1, 7, 30, 0].includes(raw.days!) ? raw.days! : 7,
    remember: raw.remember !== false,
    auto: raw.auto === true,
    sites: Array.isArray(raw.sites) ? raw.sites.filter((t) => typeof t === 'string') : [],
    domain: raw.domain === true,
    translationModel: model(raw.translationModel),
    groupingModel: model(raw.groupingModel),
    region: string(raw.region),
  };
}
export function visibleActions(b: BallOptions, url: string) {
  return b.actions.filter((a) => a.enabled && matchesPageScope(url, a.scope));
}
export function removeBallAction(b: BallOptions, id: string) {
  return isCustom(id) ? { ...b, actions: b.actions.filter((a) => a.id !== id) } : b;
}
export function shortcutKey(e: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'shiftKey' | 'metaKey'>) {
  if (!(e.ctrlKey || e.altKey || e.metaKey) || e.key.length !== 1) return '';
  return [
    e.ctrlKey && 'Ctrl',
    e.altKey && 'Alt',
    e.shiftKey && 'Shift',
    e.metaKey && 'Meta',
    e.key.toUpperCase(),
  ]
    .filter(Boolean)
    .join('+');
}
