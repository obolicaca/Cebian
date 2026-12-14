import { getUiLanguage } from '@/lib/i18n';
import { label } from '@/lib/page-actions/ball-labels';
import { resolveSelectionTranslation, selectionSettings, type SelectionSource } from '@/lib/page-actions/selection-translation';
import { lastSelectedModel, pageActionsConfig, pageInteractionSettings, resolvePageInteractionSettings } from '@/lib/persistence/storage';

export async function selectionSource(text: string, override?: SelectionSource) {
  const [actions, settings, chat] = await Promise.all([
    pageActionsConfig.getValue(), pageInteractionSettings.getValue(), lastSelectedModel.getValue(),
  ]);
  const { ball, toolbarModel } = resolvePageInteractionSettings(settings);
  const config = selectionSettings(actions?.builtin?.translate?.translation);
  const translation = resolveSelectionTranslation(config, ball, text, getUiLanguage(), override);
  const model = config.model === 'model' ? config.independent : config.model === 'toolbar' ? toolbarModel ?? chat : chat;
  const webModel = ball.service === 'model' ? ball.translationModel : ball.service === 'chat' ? chat : undefined;
  return { ...translation, ai: model?.modelId, web: webModel?.modelId || label(ball.service) };
}

type Translator = { translate(text: string): Promise<string>; destroy(): void };
export async function translateLocally(text: string, source: string, target: string, signal: AbortSignal) {
  const api = (window as Window & { Translator?: {
    create(options: { sourceLanguage: string; targetLanguage: string; signal: AbortSignal }): Promise<Translator>;
  } }).Translator;
  if (!api) throw Error('unsupported');
  try {
    const detection = source ? undefined : await chrome.i18n.detectLanguage(text).catch(() => undefined);
    const detected = detection?.languages.find(item => item.language !== 'und')?.language;
    const sourceLanguage = source || detected || (/\p{Script=Han}/u.test(text) ? 'zh' : 'en');
    const translator = await api.create({ sourceLanguage, targetLanguage: target, signal });
    try {
      signal.throwIfAborted();
      return await translator.translate(text);
    } finally {
      translator.destroy();
    }
  } catch {
    throw Error('unsupported');
  }
}
