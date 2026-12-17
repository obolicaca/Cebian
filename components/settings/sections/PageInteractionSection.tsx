import { storage } from '#imports';
import { selectionSettings, selectionSource } from '@/lib/page-actions/selection-translation';
import { label as ballLabel } from '@/lib/page-actions/ball-labels';
import { listUsableModelGroups } from '@/lib/providers/usable-models';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate, useOutletContext, useParams, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { BallSlider, BallSettings, BallJump, ShortcutEditor } from '@/components/settings/page-interaction/BallSettings';
import { pageInteractionLock, ShortcutConflict, type BallOptions } from '@/lib/page-actions/ball';
import { Switch } from '@/components/ui/switch';
import { ModelSelector } from '@/components/chat/ModelSelector';
import {
  SettingsCard,
  SettingsChipRadioGroup,
  SettingsGroup,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  type RadioOption,
} from '@/components/settings/SettingsPrimitives';
import { PageScopeEditor } from '@/components/settings/page-interaction/PageScopeEditor';
import { ToolbarActionList } from '@/components/settings/page-interaction/ToolbarActionList';
import { ToolbarActionEditor } from '@/components/settings/page-interaction/ToolbarActionEditor';
import type { SettingsOutletContext } from '@/components/settings/SettingsLayout';
import { useStorageItem } from '@/hooks/useStorageItem';
import { useIsDark } from '@/hooks/useIsDark';
import {
  lastSelectedModel,
  pageActionsConfig,
  pageInteractionSettings,
  resolvePageActionsConfig,
  resolvePageInteractionSettings,
  providerCredentials,
  customProviders as customProvidersStorage,
  type ModelIdentity,
  type PageInteractionSettings,
  type ToolbarPlacement,
} from '@/lib/persistence/storage';
import { getBuiltinDefaultSystemPrompt, listPageActions, translationPrompt } from '@/lib/page-actions/actions';
import { resolvePageScope } from '@/lib/page-actions/match';
import {
  deleteCustomAction,
  moveAction,
  newActionDraft,
  saveActionDraft,
  setActionEnabled,
} from '@/lib/page-actions/edit-config';
import { isBuiltinPageActionId, type PageActionDraft, type PageActionsConfig } from '@/lib/page-actions/types';
import { t } from '@/lib/i18n';

const TOOLBAR_PLACEMENT_OPTIONS: RadioOption<ToolbarPlacement>[] = [
  { value: 'above', getLabel: () => t('settings.pageInteraction.toolbar.placement.above') },
  { value: 'below', getLabel: () => t('settings.pageInteraction.toolbar.placement.below') },
];

/**
 * 页面交互设置的主面板：两块 UI 的显示开关与页面生效范围、工具条模型（复用聊天的
 * `ModelSelector`，`inheritOption` 提供「跟随主模型」）、工具条动作列表。
 */
function PageInteractionPanel({ onEditAction }: { onEditAction: (id: string) => void }) {
  const [stored, , readFailed, loading] = useStorageItem(pageInteractionSettings, undefined);
  const [providers] = useStorageItem(providerCredentials, {});
  const [customProviderList] = useStorageItem(customProvidersStorage, []);
  const [storedActions, setStoredActions, actionsFailed, actionsLoading] = useStorageItem(pageActionsConfig, undefined);
  const placementLabelId = useId();
  const placementHintId = useId();
  const [chat] = useStorageItem(lastSelectedModel, null);

  const settings = resolvePageInteractionSettings(stored);
  const toolbarDisabled = loading || readFailed || !settings.showSelectionToolbar;
  const [query, setQuery] = useSearchParams();
  const shortcut = query.get('shortcut') || (query.get('translation') === '1' ? 'translate' : null);
  const active = settings.ball.actions.find(item => item.id === shortcut);
  const openShortcut = (id: string, cache = false) => {
    setQuery({ shortcut: id, ...(cache ? { section: 'cache' } : {}) }, { replace: true });
  };
  const backToShortcuts = () => setQuery({ section: 'actions' }, { replace: true });
  useEffect(() => {
    if (loading || readFailed) return;
    if (shortcut && !settings.showFloatingBall) {
      setQuery({}, { replace: true });
    } else if (shortcut && shortcut !== 'new' && !active) {
      toast.error(t('errors.pageActionGone'));
      setQuery({ section: 'actions' }, { replace: true });
    } else if (!shortcut && query.get('section') === 'actions') {
      document.getElementById('ball-actions')?.scrollIntoView({ block: 'start' });
    }
  }, [loading, readFailed, shortcut, active?.id, settings.showFloatingBall, query, setQuery]);
  // Serialize settings and floating button edits on the extension origin.
  const patch = (next: Partial<PageInteractionSettings>, ball?: Partial<BallOptions> | ((b:BallOptions)=>Partial<BallOptions>)) => {
    const saving = navigator.locks.request<void>(pageInteractionLock, async () => {
      const current = resolvePageInteractionSettings(await pageInteractionSettings.getValue());
      if (ball) next.ball = { ...current.ball, ...(typeof ball==="function"?ball(current.ball):ball) };
      await pageInteractionSettings.setValue({ ...current, ...next });
    });
    void saving.catch(error => toast.error(error instanceof ShortcutConflict
      ? t('settings.pageInteraction.ball.conflict') : t('errors.pageActionSaveFailed')));
    return saving;
  };
  const update = (ball: Partial<BallOptions> | ((b:BallOptions)=>Partial<BallOptions>)) => patch({}, ball);

  const actionsConfig = resolvePageActionsConfig(storedActions);
  const actions = listPageActions(actionsConfig);
  const selection = selectionSettings(actions.find(action => action.id === 'translate')?.translation);
  const source = selectionSource(selection, settings.ball);
  const groups = useMemo(() => listUsableModelGroups(providers, customProviderList), [providers, customProviderList]);
  function modelName(identity?: ModelIdentity | null) {
    if (!identity) return;
    return groups.find(group => group.provider === identity.provider)?.models
      .find(model => model.id === identity.modelId)?.name || undefined;
  }
  function translationSummary(service: typeof source.service, independent?: ModelIdentity) {
    if (service === 'unavailable') return ballLabel(service);
    if (service !== 'toolbar' && service !== 'chat' && service !== 'model') {
      return `${ballLabel('service')} · ${ballLabel(service)}`;
    }
    const toolbar = service === 'toolbar' ? settings.toolbarModel : undefined;
    const identity = service === 'model' ? independent : chat;
    const fallback = service === 'toolbar' ? t('pageActions.translation.toolbar') : ballLabel(service);
    const name = modelName(toolbar) || modelName(identity) || (toolbar || identity || service === 'model'
      ? t('errors.modelUnavailable') : fallback);
    return `${t('pageActions.translation.ai')} · ${name}`;
  }
  const { ball } = settings;
  const pageSummary = `${ballLabel(ball.reading)} · ${translationSummary(ball.service, ball.translationModel)}`;
  // 列表上的启停 / 调序 / 删除都是即时写入；写失败要出声，否则用户以为改上了。
  const writeActions = (next: PageActionsConfig) => {
    void setStoredActions(next).catch((err) => {
      console.warn('[page-actions] update actions failed:', err);
      toast.error(t('errors.pageActionSaveFailed'));
    });
  };

  if (shortcut && !readFailed) {
    if (loading || !settings.showFloatingBall || (!active && shortcut !== 'new')) return null;
    return <ShortcutEditor key={shortcut} action={active} creating={shortcut === 'new'}
      cache={query.get('section') === 'cache'} ball={settings.ball} update={update} cancel={backToShortcuts} />;
  }

  return (
    <SettingsPage className="page-interaction-settings">
      <SettingsHeader
        title={t('settings.pageInteraction.title')}
        action={
          <BallJump
            hover={ball.hover}
            open={openShortcut}
            disabled={loading || readFailed || !settings.showFloatingBall}
          />
        }
      />

      <fieldset disabled={loading || readFailed} className="min-w-0 space-y-5">
        <SettingsCard divided={false}>
          <SettingsRow
            htmlFor="page-show-ball"
            title={t('settings.pageInteraction.ball.label')}
            description={t('settings.pageInteraction.ball.hint')}
            control={
              <Switch
                id="page-show-ball"
                checked={settings.showFloatingBall}
                onCheckedChange={(v) => patch({ showFloatingBall: v })}
              />
            }
          />
        </SettingsCard>

        <fieldset
          disabled={!settings.showFloatingBall}
          inert={!settings.showFloatingBall}
          className="min-w-0 space-y-5 disabled:opacity-50"
        >
          <BallAppearance settings={settings} disabled={loading || readFailed} onChange={patch} update={update} />
          <BallSettings open={openShortcut} ball={ball} update={update} translationSummary={pageSummary} />
          <SettingsGroup
            id="ball-scope"
            title={t('settings.pageInteraction.ball.scope')}
            description={t('settings.pageInteraction.ball.scopeHint')}
          >
            <SettingsCard divided={false} padded>
              <PageScopeEditor scope={settings.ballPages} onChange={ballPages => patch({ ballPages })} />
            </SettingsCard>
          </SettingsGroup>
        </fieldset>
      </fieldset>

      <div className="space-y-5">
        <SettingsCard divided={false}>
          <SettingsRow
            htmlFor="page-show-toolbar"
            title={t('settings.pageInteraction.toolbar.label')}
            description={t('settings.pageInteraction.toolbar.hint')}
            control={
              <Switch
                id="page-show-toolbar"
                disabled={loading || readFailed}
                checked={settings.showSelectionToolbar}
                onCheckedChange={(v) => patch({ showSelectionToolbar: v })}
              />
            }
          />
        </SettingsCard>

        <fieldset
          key={toolbarDisabled ? 'disabled' : 'enabled'}
          disabled={toolbarDisabled}
          inert={toolbarDisabled}
          className="min-w-0 space-y-5 disabled:opacity-50"
        >
          <SettingsCard>
            <SettingsRow
              layout="responsive"
              labelId={placementLabelId}
              title={t('settings.pageInteraction.toolbar.placement.label')}
              description={t('settings.pageInteraction.toolbar.placement.hint')}
              descriptionId={placementHintId}
              control={
                <SettingsChipRadioGroup
                  value={settings.toolbarPlacement}
                  options={TOOLBAR_PLACEMENT_OPTIONS}
                  onChange={(v) => patch({ toolbarPlacement: v })}
                  labelId={placementLabelId}
                  describedBy={placementHintId}
                />
              }
            />

            <SettingsRow
              title={t('settings.pageInteraction.model.label')}
              description={t('settings.pageInteraction.model.hint')}
              control={
                <ModelSelector
                  activeModel={settings.toolbarModel ?? null}
                  configuredProviders={providers}
                  customProviders={customProviderList}
                  onSelect={(provider, modelId) => patch({ toolbarModel: { provider, modelId } })}
                  inheritOption={{
                    label: t('settings.pageInteraction.model.followMain'),
                    onSelect: () => patch({ toolbarModel: undefined }),
                  }}
                />
              }
            />
          </SettingsCard>

          <SettingsGroup
            title={t('settings.pageInteraction.actions.title')}
            description={t('settings.pageInteraction.actions.hint')}
          >
            {actionsFailed || actionsLoading ? (
              <SettingsCard divided={false} padded>
                <p role="status" className="text-sm text-muted-foreground">
                  {actionsFailed ? t('settings.pageInteraction.actions.loadFailed') : t('common.loading')}
                </p>
              </SettingsCard>
            ) : (
              <ToolbarActionList
                translationSummary={translationSummary(source.service, source.independent)}
                searchSummary={t(`pageActions.searchMode.${settings.searchMode}`)}
                actions={actions}
                onToggle={(id, enabled) => writeActions(setActionEnabled(actionsConfig, id, enabled))}
                onMove={(id, delta) => writeActions(moveAction(actionsConfig, id, delta))}
                onDelete={(id) => writeActions(deleteCustomAction(actionsConfig, id))}
                onEdit={onEditAction}
                onCreate={() => onEditAction(NEW_ACTION_SEGMENT)}
              />
            )}
          </SettingsGroup>

          <SettingsGroup
            title={t('settings.pageInteraction.toolbar.scope')}
            description={t('settings.pageInteraction.toolbar.scopeHint')}
          >
            <SettingsCard divided={false} padded>
              <PageScopeEditor scope={settings.toolbarPages} onChange={toolbarPages => patch({ toolbarPages })} />
            </SettingsCard>
          </SettingsGroup>
        </fieldset>
      </div>
    </SettingsPage>
  );
}

/** 编辑页的「新建」占位段：URL 里出现 `action/new` 表示还没落库的新动作。 */
const NEW_ACTION_SEGMENT = 'new';

/** 按 id 从配置取出可编辑草稿；动作不存在返回 null。 */
function draftFor(config: PageActionsConfig, actionId: string): PageActionDraft | null {
  const action = listPageActions(config).find((a) => a.id === actionId);
  if (!action) return null;
  const builtinPrompt = isBuiltinPageActionId(action.id)
    ? config.builtin[action.id]?.systemPrompt
    : undefined;
  return {
    id: action.id,
    translation: action.translation,
    kind: action.kind,
    label: action.label,
    ...(action.kind === 'builtin'
      ? {
          systemPromptOverridden: Boolean(builtinPrompt?.trim()),
        }
      : {}),
    systemPrompt:
      action.kind === 'builtin' && isBuiltinPageActionId(action.id)
        ? builtinPrompt?.trim()
          ? action.id === 'translate' ? translationPrompt(builtinPrompt) : builtinPrompt
          : getBuiltinDefaultSystemPrompt(action.id)
        : config.custom.find((a) => a.id === action.id)?.systemPrompt ?? '',
    pages: resolvePageScope(action.pages),
    transform: action.transform ?? '',
  };
}

/**
 * 编辑页：按 id 从配置取出草稿（`new` 则起一份空白草稿），保存后回列表。
 *
 * 草稿必须等 storage **真正加载完**再生成：`useStorageItem` 首帧给的是 fallback
 * （这里传 undefined 正好当作「还没加载」的信号），拿它建草稿会让已有动作查不到、
 * 已有 overlay 被空值覆盖。故 `undefined` 期间什么都不做，加载完只初始化一次。
 */
function ActionEditorRoute({ actionId, onBack }: { actionId: string; onBack: () => void }) {
  const [storedActions, setStoredActions] = useStorageItem(pageActionsConfig, undefined);
  const [interaction, , readFailed, loading] = useStorageItem(pageInteractionSettings, undefined);
  const settings = resolvePageInteractionSettings(interaction);
  const disabled = readFailed || !settings.showSelectionToolbar;
  const [initial, setInitial] = useState<PageActionDraft | null>(null);
  const [gone, setGone] = useState(false);
  const [saving, setSaving] = useState(false);
  // 写入是异步的，期间用户可能已经离开这个路由；卸载后就不该再导航、弹 toast 或改状态。
  const mountedRef = useRef(true);
  useEffect(() => () => {
    mountedRef.current = false;
  }, []);

  const loaded = storedActions !== undefined;

  useEffect(() => {
    if (!loaded || initial || gone) return;
    const config = resolvePageActionsConfig(storedActions);
    const draft =
      actionId === NEW_ACTION_SEGMENT
        ? newActionDraft(config)
        : draftFor(config, actionId);
    if (draft) setInitial(draft);
    else setGone(true);
  }, [loaded, storedActions, actionId, initial, gone]);

  // 动作不存在（多端删除 / 手改数据 / 陈旧链接）：回列表。导航放 effect 里做，
  // render 期调 navigate 会触发 React 的「渲染时更新另一个组件」告警。
  useEffect(() => {
    if (gone) onBack();
  }, [gone, onBack]);

  // 加载中或正要回列表：不渲染半成品表单。
  if (loading || !initial) return null;

  const handleSave = async (draft: PageActionDraft, searchMode?: PageInteractionSettings['searchMode']) => {
    const config = resolvePageActionsConfig(storedActions);
    // 编辑期间这个自定义动作被别处删掉了：upsert 会把它静默复活，宁可告知并回列表。
    if (draft.kind === 'custom' && actionId !== NEW_ACTION_SEGMENT) {
      if (!config.custom.some((a) => a.id === draft.id)) {
        toast.error(t('errors.pageActionGone'));
        onBack();
        return;
      }
    }
    setSaving(true);
    try {
      if (draft.id === 'search' && searchMode) {
        await navigator.locks.request(pageInteractionLock, async () => {
          const current = resolvePageInteractionSettings(await pageInteractionSettings.getValue());
          if (!current.showSelectionToolbar) throw new Error('Toolbar disabled');
          const latest = resolvePageActionsConfig(await pageActionsConfig.getValue());
          await storage.setItems([
            { item: pageInteractionSettings, value: { ...current, searchMode } },
            { item: pageActionsConfig, value: saveActionDraft(latest, draft) },
          ]);
        });
      } else {
        await setStoredActions(saveActionDraft(config, draft));
      }
      if (mountedRef.current) onBack();
    } catch (err) {
      // 写入失败就留在编辑页，别把用户刚填的内容随卸载一起丢掉。
      console.warn('[page-actions] save action failed:', err);
      if (mountedRef.current) toast.error(t('errors.pageActionSaveFailed'));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <ToolbarActionEditor searchMode={settings.searchMode} disabled={disabled} initial={initial} saving={saving} onSave={handleSave} onBack={onBack} />
  );
}

/**
 * PageInteractionSection — 页面交互设置（挂在 `page-interaction/*`）。
 *
 * 主面板与单个动作的编辑页是同一个 section 的两个视图，用子路由切换而不是弹窗：
 * 侧边栏窄，编辑页里的提示词编辑器与规则列表需要整幅宽度。设置导航刻意不为编辑页
 * 新增 tab（现有 tab 已偏多）。
 */
export function PageInteractionSection() {
  const { basePath } = useOutletContext<SettingsOutletContext>();
  const params = useParams();
  const navigate = useNavigate();

  const splat = params['*'] ?? '';
  const editingId = splat.startsWith('action/') ? splat.slice('action/'.length) : null;

  const backToList = useCallback(() => {
    navigate(`${basePath}/page-interaction`, { replace: true });
  }, [basePath, navigate]);

  const editAction = useCallback(
    (id: string) => {
      navigate(`${basePath}/page-interaction/action/${id}`, { replace: true });
    },
    [basePath, navigate],
  );

  if (editingId) {
    // key：切换编辑对象时重建组件，让草稿的初始值重新求值。
    return <ActionEditorRoute key={editingId} actionId={editingId} onBack={backToList} />;
  }
  return <PageInteractionPanel onEditAction={editAction} />;
}

function BallAppearance({ settings, disabled, onChange, update }: {
  update: (change: Partial<BallOptions> | ((b:BallOptions)=>Partial<BallOptions>)) => Promise<void>;
  settings: PageInteractionSettings;
  disabled: boolean;
  onChange: (change: Partial<Pick<PageInteractionSettings, 'ballSize' | 'ballOpacity'>>) => void;
}) {
  const sizeId = useId();
  const isDark = useIsDark();
  const [draft, setDraft] = useState<number>();
  const dragging = useRef(false);
  const committed = useRef(false);
  const { ballSize, ballOpacity } = settings;
  useEffect(() => {
    setDraft(undefined);
  }, [ballOpacity]);
  const opacity = draft ?? ballOpacity;

  return (
    <SettingsGroup id="ball-appearance" title={t('settings.pageInteraction.ball.appearance')}>
      <SettingsCard>
        <SettingsRow
          layout="responsive"
          labelId={sizeId}
          title={t('settings.pageInteraction.ball.size')}
          control={
            <div className="flex flex-wrap items-center gap-3">
              <SettingsChipRadioGroup
                labelId={sizeId}
                disabled={disabled}
                value={String(ballSize)}
                options={[
                  { value: '32', getLabel: () => t('settings.pageInteraction.ball.small') },
                  { value: '40', getLabel: () => t('settings.pageInteraction.ball.medium') },
                  { value: '48', getLabel: () => t('settings.pageInteraction.ball.large') },
                ]}
                onChange={(v) => onChange({ ballSize: v === '32' ? 32 : v === '48' ? 48 : 40 })}
              />
              <div className="flex h-12 items-center gap-2 text-xs tabular-nums text-muted-foreground">
                <span>{ballSize}px</span>
                <span
                  className="grid place-items-center rounded-l-full border border-border/60"
                  style={{
                    width: ballSize,
                    height: ballSize,
                    opacity: opacity / 100,
                    background: 'var(--card)',
                    boxShadow: isDark
                      ? '0 3px 14px rgb(0 0 0 / 42%), inset 0 1px 0 var(--glass-rim)'
                      : '0 2px 10px rgb(0 0 0 / 14%), inset 0 1px 0 var(--glass-rim)',
                  }}
                >
                  <img className="size-3/5" src={isDark ? '/icon/ball-dark.png' : '/icon/128.png'} alt="" draggable={false} />
                </span>
              </div>
            </div>
          }
        />

        <BallSlider
          title={t('settings.pageInteraction.ball.opacity')}
          display={`${opacity}%`}
          min={20} max={100} step={1} value={[opacity]} disabled={disabled}
          onPointerDownCapture={() => {
            dragging.current = true;
            committed.current = false;
          }}
          onLostPointerCapture={() => {
            dragging.current = false;
            requestAnimationFrame(() => {
              if (!committed.current) setDraft(undefined);
            });
          }}
          onValueChange={([v]) => { if (dragging.current) setDraft(v); }}
          onValueCommit={([v]) => {
            dragging.current = false;
            committed.current = true;
            setDraft(v);
            onChange({ ballOpacity: v });
          }}
        />

        <SettingsRow
          htmlFor="ball-fullscreen"
          title={t('settings.pageInteraction.ball.fullscreen')}
          control={
            <Switch
              id="ball-fullscreen"
              checked={settings.ball.fullscreen}
              onCheckedChange={fullscreen => void update({ fullscreen })}
            />
          }
        />

        <SettingsRow
          htmlFor="ball-task-status"
          title={t('settings.pageInteraction.ball.taskStatus')}
          description={t('settings.pageInteraction.ball.taskStatusHint')}
          descriptionId="ball-task-hint"
          control={
            <Switch
              id="ball-task-status"
              aria-describedby="ball-task-hint"
              checked={settings.ball.showTaskStatus}
              onCheckedChange={showTaskStatus => void update({ showTaskStatus })}
            />
          }
        />
      </SettingsCard>
    </SettingsGroup>
  );
}
