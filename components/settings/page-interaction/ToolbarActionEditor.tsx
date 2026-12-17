import type { PageInteractionSettings } from '@/lib/persistence/storage';
import { SelectionTranslationFields } from './SelectionTranslationFields';
import { selectionSettings } from '@/lib/page-actions/selection-translation';
import { getBuiltinDefaultSystemPrompt } from '@/lib/page-actions/actions';
import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogFooter } from '@/components/ui/alert-dialog';
import { useId, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { CodeMirrorEditor } from '@/components/editor/CodeMirrorEditor';
import {
  SettingsCard,
  SettingsChipRadioGroup,
  SettingsEditorShell,
  SettingsGroup,
  SettingsHeader,
  SettingsRow,
} from '@/components/settings/SettingsPrimitives';
import { PageScopeEditor } from './PageScopeEditor';
import { useIsDark } from '@/hooks/useIsDark';
import { resetBuiltinActionDraft } from '@/lib/page-actions/edit-config';
import type { PageActionDraft } from '@/lib/page-actions/types';
import { t } from '@/lib/i18n';

type SearchMode = PageInteractionSettings['searchMode'];

interface ToolbarActionEditorProps {
  searchMode: SearchMode;
  /** 初始草稿（新建 = 空白草稿，编辑 = 由现有动作转来）。 */
  initial: PageActionDraft;
  disabled: boolean;
  onSave: (draft: PageActionDraft, searchMode?: SearchMode) => void;
  /** 正在写入 storage：按钮禁用并显示为进行中，避免重复提交。 */
  saving?: boolean;
  onBack: () => void;
}

/**
 * 单个划词动作的编辑页（页面交互设置下的子路由，不用 Dialog——侧边栏太窄，
 * CodeMirror 与规则列表在弹窗里铺不开）。
 *
 * 表单在本地缓冲、点保存才写库：提示词是 CodeMirror 文档，逐字符写 storage 既嘈杂
 * 又会把半成品配置推给正在浏览的页面。
 *
 * 后处理脚本写的是完整的 `transform(text, vars)` 函数（宿主按名字查到并调用），不是函数体。
 *
 * 内置与自定义动作共用同一组字段。内置动作的 prompt 草稿会装入本地化默认值；用户清空
 * 后保存即删除覆盖值，下次打开仍显示当前语言的默认 prompt。
 */
export function ToolbarActionEditor({ searchMode, disabled, initial, onSave, saving, onBack }: ToolbarActionEditorProps) {
  const [draft, setDraft] = useState<PageActionDraft>(initial);
  const [promptEditorKey, setPromptEditorKey] = useState(0);
  const isDark = useIsDark();
  const searchModeLabelId = useId();
  const [editedMode, setEditedMode] = useState<SearchMode>();
  const mode = editedMode ?? searchMode;
  const engineSearch = draft.id === 'search' && mode === 'engine';
  const promptLabelId = useId();
  const transformLabelId = useId();

  const [confirm, setConfirm] = useState(false);
  const translating = draft.id === 'translate';
  const config = selectionSettings(draft.translation);
  const dirty = translating && (draft.systemPrompt !== initial.systemPrompt || draft.transform !== initial.transform ||
    JSON.stringify(draft.pages) !== JSON.stringify(initial.pages) ||
    JSON.stringify(config) !== JSON.stringify(selectionSettings(initial.translation)));
  const exit = () => dirty ? setConfirm(true) : onBack();
  const needsModel = translating && config.mode === 'ai' && config.model === 'model' && !config.independent;
  const isBuiltin = draft.kind === 'builtin';
  // 自定义动作至少要有名字和提示词才存得住；内置动作随时可存（全空即回到默认）。
  const canSave = isBuiltin || (draft.label.trim().length > 0 && draft.systemPrompt.trim().length > 0);

  const resetBuiltin = () => {
    if (draft.id === 'search') setEditedMode('ai');
    setDraft(resetBuiltinActionDraft(draft));
    // CodeMirror 的外部 value 同步会触发 onChange；重建实例可避免把程序化重置标成用户覆盖
    setPromptEditorKey((key) => key + 1);
  };

  const titleText = translating
    ? t('pageActions.translation.edit')
    : isBuiltin
      ? t('settings.pageInteraction.actions.editBuiltin')
      : t('settings.pageInteraction.actions.editCustom');

  return (
    <SettingsEditorShell
      header={
        <SettingsHeader
          onBack={exit}
          title={
            <span className="inline-flex max-w-full items-center gap-2">
              <span className="min-w-0 truncate">{titleText}</span>
              {translating && (
                <span className="shrink-0 rounded-[5px] border border-border bg-muted px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
                  {t('settings.pageInteraction.actions.builtin')}
                </span>
              )}
            </span>
          }
          action={dirty ? <span className="text-xs font-medium text-primary">{t('pageActions.translation.unsaved')}</span> : undefined}
        />
      }
      footer={
        !disabled ? (
          <>
            {isBuiltin ? (
              <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={resetBuiltin}>
                <RotateCcw className="size-4" />
                {t('common.reset')}
              </Button>
            ) : (
              <span />
            )}
            <div className="flex gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={exit}>
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!canSave || saving || needsModel}
                onClick={() => onSave(draft, editedMode)}
              >
                {t('common.save')}
              </Button>
            </div>
          </>
        ) : undefined
      }
    >
      {disabled ? (
        <SettingsCard divided={false} padded>
          <p role="status" className="text-sm text-muted-foreground">{t('settings.pageInteraction.toolbar.disabled')}</p>
        </SettingsCard>
      ) : (
        <>
          <SettingsCard>
            <SettingsRow layout="stack" htmlFor="action-label" title={t('settings.pageInteraction.actions.label')}>
              <Input
                id="action-label"
                value={draft.label}
                onChange={(e) => setDraft({ ...draft, label: e.target.value })}
                placeholder={t('settings.pageInteraction.actions.labelPlaceholder')}
                disabled={isBuiltin}
              />
            </SettingsRow>

            {draft.id === 'search' && (
              <SettingsRow
                layout="responsive"
                labelId={searchModeLabelId}
                title={t('pageActions.searchMode.label')}
                control={
                  <SettingsChipRadioGroup<SearchMode>
                    value={mode}
                    options={[
                      { value: 'ai', getLabel: () => t('pageActions.searchMode.ai') },
                      { value: 'engine', getLabel: () => t('pageActions.searchMode.engine') },
                    ]}
                    onChange={setEditedMode}
                    labelId={searchModeLabelId}
                  />
                }
              />
            )}

            {translating && (
              <div className="p-3.5">
                <SelectionTranslationFields config={config} change={translation => setDraft({ ...draft, translation })} />
              </div>
            )}
          </SettingsCard>

          {draft.id !== 'quote' && !engineSearch && (!translating || config.mode === 'ai') && (
            <SettingsCard divided={false}>
              <SettingsRow
                layout="stack"
                labelId={promptLabelId}
                title={t('settings.pageInteraction.actions.prompt')}
                description={!translating ? t('settings.pageInteraction.actions.promptHint', ['{{']) : undefined}
                control={
                  translating ? (
                    <button
                      type="button"
                      className="text-xs font-medium text-primary hover:underline"
                      onClick={() => {
                        setDraft({ ...draft, systemPrompt: getBuiltinDefaultSystemPrompt('translate'), systemPromptOverridden: false });
                        setPromptEditorKey(key => key + 1);
                      }}
                    >
                      {t('pageActions.translation.restore')}
                    </button>
                  ) : undefined
                }
              >
                <div className="h-56 overflow-hidden rounded-[8px] border border-border">
                  <CodeMirrorEditor
                    key={promptEditorKey}
                    value={draft.systemPrompt}
                    onChange={(value) =>
                      setDraft({
                        ...draft,
                        systemPrompt: value,
                        systemPromptOverridden: isBuiltin || undefined,
                      })
                    }
                    language="markdown"
                    isDark={isDark}
                    templateVarScene={translating ? 'translation' : 'pageAction'}
                    labelledBy={promptLabelId}
                    placeholder={t('settings.pageInteraction.actions.promptPlaceholder', [
                      '{{selected_text}}',
                      translating ? '{{target_language}}' : '{{ui_language}}',
                    ])}
                  />
                </div>
              </SettingsRow>
            </SettingsCard>
          )}

          <SettingsGroup title={t('settings.pageInteraction.actions.pages')}>
            <SettingsCard divided={false} padded>
              <PageScopeEditor
                scope={draft.pages}
                onChange={(pages) => setDraft({ ...draft, pages })}
              />
            </SettingsCard>
          </SettingsGroup>

          {draft.id !== 'quote' && !engineSearch && (
            <SettingsCard divided={false} padded>
              <div className="space-y-2">
                <div id={transformLabelId} className="text-sm font-medium">
                  {t('settings.pageInteraction.actions.transform')}
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t('settings.pageInteraction.actions.transformHint')}
                </p>
                <div className="h-40 overflow-hidden rounded-[8px] border border-border">
                  <CodeMirrorEditor
                    value={draft.transform}
                    onChange={(value) => setDraft({ ...draft, transform: value })}
                    language="javascript"
                    isDark={isDark}
                    labelledBy={transformLabelId}
                    placeholder={t('settings.pageInteraction.actions.transformPlaceholder')}
                  />
                </div>
              </div>
            </SettingsCard>
          )}
        </>
      )}

      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent aria-describedby={undefined}>
          <AlertDialogTitle>{t('pageActions.translation.confirm')}</AlertDialogTitle>
          <AlertDialogFooter>
            <Button variant="ghost" onClick={() => setConfirm(false)}>{t('pageActions.translation.keep')}</Button>
            <Button variant="outline" onClick={onBack}>{t('pageActions.translation.discard')}</Button>
            <Button disabled={disabled || saving || needsModel} onClick={() => { setConfirm(false); onSave(draft); }}>{t('pageActions.translation.save')}</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsEditorShell>
  );
}
