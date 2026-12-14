import type { ModelIdentity } from '@/lib/persistence/storage';
import { isTranslationLanguage, services, type BallOptions, type Service } from './ball';

export type SelectionSource = 'ai' | 'follow' | Exclude<Service, 'model' | 'chat'>;
export interface SelectionTranslation {
  mode: 'ai' | 'service';
  model: 'toolbar' | 'chat' | 'model';
  independent?: ModelIdentity;
  service: Exclude<SelectionSource, 'ai'>;
  direction: 'follow' | 'custom' | 'smart';
  sourceLanguage: string;
  language: string;
}

function isSelectionService(value: unknown): value is SelectionTranslation['service'] {
  return value === 'follow' || services.some(id => id !== 'chat' && id !== 'model' && id === value);
}

export function selectionSettings(raw?: Partial<SelectionTranslation>): SelectionTranslation {
  const service = raw?.service ?? 'follow';
  const independent = raw?.independent;
  return {
    mode: raw?.mode === 'service' ? 'service' : 'ai',
    model: raw?.model === 'chat' || raw?.model === 'model' ? raw.model : 'toolbar',
    independent: typeof independent?.provider === 'string' && typeof independent.modelId === 'string' ? independent : undefined,
    service: isSelectionService(service) ? service : 'unavailable',
    direction: raw?.direction === 'custom' || raw?.direction === 'smart' ? raw.direction : 'follow',
    sourceLanguage: isTranslationLanguage(raw?.sourceLanguage) ? raw.sourceLanguage : '',
    language: isTranslationLanguage(raw?.language) ? raw.language : '',
  };
}

export function resolveSelectionTranslation(raw: SelectionTranslation | undefined, ball: BallOptions,
  text: string, uiLanguage: string, override?: SelectionSource) {
  const config = selectionSettings(raw);
  const { source, service, independent } = selectionSource(config, ball, override);
  const pair = config.direction === 'custom' ? config : ball;
  let sourceLanguage = pair.sourceLanguage;
  let target = pair.language || uiLanguage;
  if (config.direction === 'smart') {
    const chinese = /\p{Script=Han}/u.test(text);
    sourceLanguage = chinese ? 'zh-CN' : 'en';
    target = chinese ? 'en' : 'zh-CN';
  }
  return { source, service, independent, sourceLanguage, target };
}

export function selectionSource(config: SelectionTranslation, ball: BallOptions, override?: SelectionSource) {
  const source = override ?? (config.mode === 'ai' ? 'ai' : config.service);
  if (source !== 'ai' && !isSelectionService(source)) throw Error('unsupported');
  const service = source === 'follow' ? ball.service : source === 'ai' ? config.model : source;
  const independent = source === 'follow' ? ball.translationModel : config.independent;
  return { source, service, independent };
}
