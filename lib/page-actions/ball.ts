import type { ModelIdentity } from '@/lib/persistence/storage';
import { translationLanguages, resolveLearning, type Learning } from './learning';
import { styleNames, validInk, type TranslationStyle } from './translation-style';
import { matchesPageScope, resolvePageScope, type PageScope } from './match';

export const pageInteractionLock = 'cebian-page-interaction';
export const builtin = ['summary', 'translate', 'extract', 'tabs'] as const;
export function isTranslationLanguage(value: unknown): value is string {
  return value === '' || translationLanguages.some(code => code === value);
}
export const freeServices = [
  'google', 'microsoft', 'vivaldi', 'volcengine', 'youdao', 'alibaba', 'so360', 'iTranslate', 'pons', 'lara',
] as const;
export type FreeService = (typeof freeServices)[number];
export const serviceGroups = {
  freeGroup: freeServices,
  aiGroup: ['chat', 'model'],
  otherGroup: ['local', 'googleApi', 'azure'],
} as const;
export const services = Object.values(serviceGroups).flat();
export function isFreeService(service: string): service is FreeService {
  return freeServices.some((id) => id === service);
}
export function isChineseEnglishOnly(service: string) {
  return service === 'youdao' || service === 'so360';
}
export function isSimplifiedChinese(target: string) {
  return /^zh(?:[-_](?:CN|Hans|SG))?$/i.test(target);
}
export function supportsDirection(service: Service, source: string, target: string) {
  if (!isChineseEnglishOnly(service)) return true;
  if (isSimplifiedChinese(target)) return !source || source === 'en';
  return /^en(?:-|$)/i.test(target) && (!source || isSimplifiedChinese(source));
}
export type Service = (typeof services)[number] | 'unavailable';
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
  showTaskStatus: boolean;
  hover: boolean;
  delay: number;
  fullscreen: boolean;
  actions: Shortcut[];
  switchKey: string;
  service: Service;
  sourceLanguage: string;
  language: string;
  reading: Reading;
  wordLearning: boolean;
  learning: Learning;
  translationStyle: TranslationStyle;
  translationColor: string;
  whole: boolean;
  paidFullPage: boolean;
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
  const sourceLanguage = isTranslationLanguage(raw.sourceLanguage) ? raw.sourceLanguage : '';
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
        : { name: string(a.name).trim() || undefined }),
    });
  }
  // 移除服务后必须由用户重新指定接收方，不能自动切到对话模型。
  const service = raw.service == null ? 'chat' : services.find((s) => s === raw.service) ?? 'unavailable';
  return {
    showTaskStatus: raw.showTaskStatus !== false,
    hover: raw.hover !== false,
    fullscreen: raw.fullscreen !== false,
    delay: Number.isFinite(raw.delay) ? Math.max(0, Math.min(1000, raw.delay!)) : 200,
    actions,
    switchKey: string(raw.switchKey),
    service,
    sourceLanguage,
    language: string(raw.language),
    reading: raw.reading === 'only' ? 'only' : 'both',
    wordLearning: raw.wordLearning === true,
    learning: resolveLearning(raw.learning, sourceLanguage),
    translationColor: validInk(raw.translationColor),
    translationStyle: styleNames.find((style) => style === raw.translationStyle) ?? 'plain',
    whole: raw.whole === true,
    paidFullPage: raw.paidFullPage === true,
    cache: raw.cache === 'local' || raw.cache === 'page' ? raw.cache : 'session',
    days: [1, 7, 30, 0].includes(raw.days!) ? raw.days! : 7,
    remember: raw.remember !== false,
    auto: service !== 'unavailable' && raw.auto === true,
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
export class ShortcutConflict extends Error {}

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
