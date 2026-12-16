import { t } from '@/lib/i18n';
import type { Shortcut, Service, serviceGroups } from './ball';
type BallKey =
  | 'hover'
  | 'delay'
  | 'fullscreen'
  | 'actions'
  | 'drag'
  | 'jump'
  | 'scope'
  | 'keys'
  | 'unset'
  | 'conflict'
  | 'switchMode'
  | 'more'
  | 'visit'
  | 'site'
  | 'off'
  | 'settings'
  | 'translation'
  | 'source'
  | 'both'
  | 'only'
  | 'bothHint'
  | 'onlyHint'
  | 'wordLearning'
  | 'wordLearningHint'
  | 'service'
  | Service
  | keyof typeof serviceGroups
  | 'queryNotice'
  | 'chineseEnglish'
  | 'direction'
  | 'originalLanguage'
  | 'detectLanguage'
  | 'searchLanguages'
  | 'closeLanguages'
  | 'noLanguages'
  | 'resetLanguages'
  | 'simplified'
  | 'shortTW'
  | 'shortHK'
  | 'traditionalTW'
  | 'traditionalHK'
  | 'target'
  | 'followShort'
  | 'follow'
  | 'range'
  | 'main'
  | 'whole'
  | 'cache'
  | 'page'
  | 'session'
  | 'persist'
  | 'purge'
  | 'days'
  | 'forever'
  | 'day'
  | 'refresh'
  | 'reset'
  | 'remember'
  | 'auto'
  | 'group'
  | 'ai'
  | 'domain'
  | 'privacy'
  | 'offline'
  | 'protect'
  | 'undo'
  | 'undone'
  | 'done'
  | 'none'
  | 'partial'
  | 'name'
  | 'prompt'
  | 'defaults'
  | 'dest'
  | 'panel'
  | 'popup'
  | 'popupHint'
  | 'panelHint'
  | 'icon'
  | 'choose'
  | 'search'
  | 'actionModel'
  | 'groupModel'
  | 'transModel'
  | 'addTranslationModel'
  | 'addAndUse'
  | 'modelIdentifier'
  | 'remove'
  | 'start'
  | 'pause'
  | 'resume'
  | 'retry'
  | 'quota'
  | 'failed'
  | 'empty'
  | 'unsupported'
  | 'api'
  | 'region'
  | 'notice'
  | 'paidFullPage'
  | 'paidFullPageHint'
  | 'free'
  | 'cached'
  | 'progress'
  | 'translating'
  | 'translationPaused'
  | 'limit';
export const label = (key: BallKey) => t(`settings.pageInteraction.ball.${key}`);
export function actionTitle(a: Shortcut) {
  if (a.name) return a.name;
  switch (a.id) {
    case 'summary':
      return t('chat.session.exampleSummarizeTitle');
    case 'translate':
      return t('chat.session.exampleTranslateTitle');
    case 'extract':
      return t('chat.session.exampleExtractTitle');
    case 'tabs':
      return t('chat.session.exampleTabsTitle');
    default:
      return '';
  }
}
export function defaultPrompt(id: string) {
  if (id === 'summary') return t('chat.session.exampleSummarizePrompt');
  if (id === 'extract') return t('chat.session.exampleExtractPrompt');
  return '';
}
