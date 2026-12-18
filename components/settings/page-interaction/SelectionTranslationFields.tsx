import { ChevronDown, Globe, Sparkles } from 'lucide-react';
import { getDisplayLanguage, getUiLanguage, t } from '@/lib/i18n';
import { label } from '@/lib/page-actions/ball-labels';
import { isChineseEnglishOnly } from '@/lib/page-actions/ball';
import type { SelectionTranslation } from '@/lib/page-actions/selection-translation';
import { lastSelectedModel, pageInteractionSettings, resolvePageInteractionSettings } from '@/lib/persistence/storage';
import { useStorageItem } from '@/hooks/useStorageItem';
import { TaskSelect } from '@/components/tasks/TaskSelect';
import { TranslationDirection, languageName, pairName } from '@/components/common/TranslationDirection';
import { SelectionSourcePicker } from '@/components/common/SelectionSourcePicker';
import { ModelField } from './BallSettings';

function language(code: string) {
  return languageName(code || getUiLanguage(), new Intl.DisplayNames([getDisplayLanguage()], { type: 'language' }));
}
function directionName(value: SelectionTranslation['direction']) {
  return t(`pageActions.translation.${value}`);
}
function modelName(value: SelectionTranslation['model']) {
  return value === 'toolbar' ? t('pageActions.translation.toolbar') : label(value);
}
export function SelectionTranslationFields({ config, change }: {
  config: SelectionTranslation;
  change: (next: SelectionTranslation) => void;
}) {
  const [stored] = useStorageItem(pageInteractionSettings, undefined);
  const [chat] = useStorageItem(lastSelectedModel, undefined);
  const { ball, toolbarModel } = resolvePageInteractionSettings(stored);
  const ai = config.mode === 'ai';
  const model = config.model === 'toolbar' ? toolbarModel ?? chat : chat;
  const service = config.service === 'follow' ? ball.service : config.service;
  const row = 'flex flex-wrap items-center justify-between gap-2 text-sm';
  const target = config.direction === 'smart' ? directionName('smart') : language(config.direction === 'custom' ? config.language : ball.language);
  return <div className="space-y-4 text-sm">
    <div className="font-medium">{t('pageActions.translation.method')}</div>
    <div className="grid grid-cols-2 gap-2.5">
      {(['ai', 'service'] as const).map(mode => {
        const Icon = mode === 'ai' ? Sparkles : Globe;
        return <button key={mode} type="button" aria-pressed={config.mode === mode} onClick={() => change({ ...config, mode })}
          className="flex items-start gap-2.5 rounded-[8px] border border-border bg-muted/35 p-3 text-left transition-colors hover:bg-accent/70 aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:ring-1 aria-pressed:ring-primary/30">
          <Icon className="mt-0.5 size-4 shrink-0 text-primary"/><span className="min-w-0 font-medium text-foreground">{mode === 'ai' ? t('pageActions.translation.ai') : label('service')}
            <span className="mt-1 block text-xs font-normal text-muted-foreground">{t(`pageActions.translation.${mode}Hint`)}</span></span>
        </button>;
      })}
    </div>
    <div className={row}>
      <div>{label(ai ? 'transModel' : 'service')}
        {ai && config.model !== 'model' && model && <p className="text-xs text-muted-foreground">{t('pageActions.translation.using', [model.modelId])}</p>}
      </div>
      {ai ? <TaskSelect aria-label={label('transModel')} value={config.model}
        onChange={e => change({ ...config, model: e.target.value as SelectionTranslation['model'] })}>
        {(['toolbar','chat','model'] as const).map(key => <option key={key} value={key}>{modelName(key)}</option>)}
      </TaskSelect> : <SelectionSourcePicker value={config.service} web={label(ball.service)}
        onChange={service => { if (service !== 'ai') change({ ...config, service }); }}/>}
    </div>
    {ai && config.model === 'model' && <ModelField required title={label('model')} value={config.independent}
      change={independent => change({ ...config, independent })}/>}
    {!ai && isChineseEnglishOnly(service) && <p className="text-xs text-muted-foreground">{label('chineseEnglish')}</p>}
    <div className={row}>
      <div className="flex max-w-full items-center gap-2">
        <span className="shrink-0">{label('direction')}</span>
        <label className="relative flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-within:ring-2 focus-within:ring-ring">
          <span aria-hidden className="truncate">{directionName(config.direction)}</span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0" />
          <select className="absolute inset-0 size-full cursor-pointer opacity-0"
            aria-label={label('direction')} value={config.direction}
            onChange={event => change({ ...config, direction: event.target.value as SelectionTranslation['direction'] })}>
            {(['follow', 'custom', 'smart'] as const).map(key => (
              <option key={key} value={key}>{directionName(key)}</option>
            ))}
          </select>
        </label>
      </div>
      {config.direction === 'custom' ? (
        <TranslationDirection ball={config} change={(field, value) => change({ ...config, [field]: value })} />
      ) : (
        <span className="text-xs text-muted-foreground">
          {config.direction === 'follow' ? pairName(ball) : t('pageActions.translation.smartHint')}
        </span>
      )}
    </div>
    {ai && <p className="text-xs text-muted-foreground">{t('pageActions.translation.variable', ['{{target_language}}', target])}</p>}
  </div>;
}
