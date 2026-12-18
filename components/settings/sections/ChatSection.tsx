import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ChevronRight, ShieldCheck } from 'lucide-react';
import { useNavigate, useOutletContext, useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { ModelSelector } from '@/components/chat/ModelSelector';
import { SearchEngineList } from '@/components/settings/search/SearchEngineList';
import { SearchEngineEditor } from '@/components/settings/search/SearchEngineEditor';
import {
  SettingsCard,
  SettingsChipRadioGroup,
  SettingsGroup,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  SettingsValueBadge,
  type RadioOption,
} from '@/components/settings/SettingsPrimitives';
import type { SettingsOutletContext } from '@/components/settings/SettingsLayout';
import { useStorageItem } from '@/hooks/useStorageItem';
import {
  autoTitleSettings,
  followUpSettings,
  resolveFollowUpSettings,
  followUpDelivery,
  showConversationPages,
  type FollowUpDelivery,
  sidepanelCloseBehavior,
  resolveSidePanelCloseBehavior,
  type SidePanelCloseBehavior,
  compactionModel,
  compactionSettings,
  providerCredentials,
  resolveAutoTitleSettings,
  resolveCompactionSettings,
  type CompactionMode,
  type CompactionSettings,
  customProviders as customProvidersStorage,
  userInstructions as userInstructionsStorage,
  searchEnginesConfig,
  resolveSearchEnginesConfig,
  virtualShellSettings,
  resolveVirtualShellSettings,
  type VirtualShellSettings,
} from '@/lib/persistence/storage';
import { SHELL_COMMAND_GROUPS, type ShellCommandGroupId } from '@/lib/shell/command-reference';
import { assertNever } from '@/lib/utils';
import {
  deleteCustomSearchEngine,
  moveSearchEngine,
  newSearchEngineDraft,
  resetBuiltinSearchEngine,
  saveSearchEngineDraft,
  setSearchEngineEnabled,
} from '@/lib/search/edit-config';
import { findSearchEngine, listSearchEngines } from '@/lib/search/engines';
import { updateSearchEngines } from '@/lib/search/update-config';
import type { SearchEngineDraft, SearchEnginesConfig } from '@/lib/search/types';
import { t } from '@/lib/i18n';

/**
 * 「联网搜索」区块：引擎列表 + 启停 / 调序 / 恢复默认 / 删除。这些操作即时写入；写失败要出声。
 */
function SearchEnginesPanel({ onEditEngine }: { onEditEngine: (id: string) => void }) {
  // undefined = storage 还没读出来。这一帧不能渲染可操作的列表：拿 fallback 建出来的默认
  // 配置去改开关，会把用户的覆盖层 / 自定义引擎 / 顺序整份覆盖掉。
  const [stored] = useStorageItem(searchEnginesConfig, undefined);
  const config = stored === undefined ? null : resolveSearchEnginesConfig(stored);

  // 直接写 storage、让 watch 把成功落盘的值推回界面，而不是走 useStorageItem 的乐观 setter：
  // 乐观更新在写失败时会让开关停在假状态，而「读回旧值再写一次」的回滚又可能覆盖掉
  // 中间已成功的另一次修改。少几毫秒的即时感，换界面永远只显示真实持久化状态。
  const write = (edit: (current: SearchEnginesConfig) => SearchEnginesConfig) => {
    return updateSearchEngines(edit).catch((err) => {
      console.warn('[search] update engines failed:', err);
      toast.error(t('errors.searchEngineSaveFailed'));
      return false;
    });
  };

  return (
    <SettingsGroup
      title={t('settings.chat.search.title')}
      description={t('settings.chat.search.hint')}
    >
      {config && (
        <SearchEngineList
          engines={listSearchEngines(config)}
          onToggle={(id, enabled) => write(current => setSearchEngineEnabled(current, id, enabled))}
          onMove={(id, target) => write(current => moveSearchEngine(current, id, target))}
          onReset={(id) => write(current => resetBuiltinSearchEngine(current, id))}
          onDelete={(id) => write(current => deleteCustomSearchEngine(current, id))}
          onEdit={onEditEngine}
          onCreate={() => onEditEngine(NEW_ENGINE_SEGMENT)}
        />
      )}
    </SettingsGroup>
  );
}

/** 压缩阈值滑杆的取值范围：低于 50% 压得过于频繁，高于 95% 就失去了提前量。 */
const THRESHOLD_MIN = 50;
const THRESHOLD_MAX = 95;
const THRESHOLD_STEP = 5;

/**
 * 压缩阈值行：滑杆 + 百分比读数。
 *
 * 拖动期间显示本地草稿值，松手（`onValueCommit`）才写 storage——受控 Slider 若等
 * storage 回程再更新会拖不动。写入落定后由 effect 撤掉草稿，交回 `percent` 作真相；
 * 外部（另一个窗口 / 恢复备份）改了阈值同样能把草稿冲掉。
 *
 * 草稿放在本组件而不是上层：压缩总开关被外部关掉时整行随之卸载，未松手的拖动值一并
 * 消失；否则重新开启会显示一个从未保存过的旧值。
 */
function CompactionThresholdRow({
  percent,
  onCommit,
}: {
  percent: number;
  onCommit: (percent: number) => void;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const value = draft ?? percent;
  useEffect(() => { setDraft(null); }, [percent]);
  // Radix 的 role="slider" 在 Thumb 上，Label 的 htmlFor 指不到它；改用 aria-labelledby
  // 把可见 Label 关联过去（转发逻辑见 components/ui/slider.tsx）。
  const labelId = useId();
  const valueText = t('settings.chat.compaction.threshold.value', [String(value)]);

  return (
    <SettingsRow
      layout="responsive"
      labelId={labelId}
      title={t('settings.chat.compaction.threshold.label')}
      description={t('settings.chat.compaction.threshold.hint')}
      control={
        <div className="flex items-center gap-3 @min-[30rem]:w-52">
          <Slider
            className="flex-1"
            value={[value]}
            min={THRESHOLD_MIN}
            max={THRESHOLD_MAX}
            step={THRESHOLD_STEP}
            aria-labelledby={labelId}
            aria-valuetext={valueText}
            onValueChange={([next]) => setDraft(next)}
            onValueCommit={([next]) => onCommit(next)}
          />
          <SettingsValueBadge>{valueText}</SettingsValueBadge>
        </div>
      }
    />
  );
}

/**
 * 「上下文压缩」区块：总开关 + 触发阈值 + 压缩专用模型。
 *
 * 开关与阈值同属 `compactionSettings`；模型是独立存储项 `compactionModel`（既有持久化
 * key，不并入——改 key 会静默丢掉用户已有的配置）。模型 `null` = 跟随对话主模型，复用
 * 聊天的 `ModelSelector`，由 `inheritOption` 提供「与对话模型相同」首项。
 *
 * 写入沿用 `SearchEnginesPanel` 的做法：直接写 storage、让 watch 把成功落盘的值推回界面，
 * 而不是 `useStorageItem` 的乐观 setter——乐观更新在写失败时会让开关/滑杆停在假值，后台
 * 却还在用旧配置，且用户看不到任何提示。
 */
const COMPACTION_MODE_OPTIONS: RadioOption<CompactionMode>[] = [
  { value: 'ask', getLabel: () => t('settings.chat.compaction.mode.ask') },
  { value: 'auto', getLabel: () => t('settings.chat.compaction.mode.auto') },
];

function CompactionPanel() {
  const modeLabelId = useId();
  const modeHintId = useId();
  // undefined = storage 还没读出来。这一帧不能让开关可操作：拿默认值整对象回写会把用户
  // 已存的阈值抹掉（同 SearchEnginesPanel 的守卫）。归一化交给 resolveCompactionSettings。
  const [stored] = useStorageItem(compactionSettings, undefined);
  const loaded = stored !== undefined;
  const settings = resolveCompactionSettings(stored);
  const [model, setModel] = useStorageItem(compactionModel, null);
  const [providers] = useStorageItem(providerCredentials, {});
  const [customProviderList] = useStorageItem(customProvidersStorage, []);

  const write = (patch: Partial<CompactionSettings>) => {
    // 只回写本面板可控字段；不把 resolveCompactionSettings 向上钳位后的合成 hardLimitPercent
    // 落盘，避免阈值曾调高到 95% 再调回 80% 时把默认 92% 硬安全线永久锁死在 98%。
    const next: CompactionSettings = {
      enabled: patch.enabled ?? settings.enabled,
      thresholdPercent: patch.thresholdPercent ?? settings.thresholdPercent,
      mode: patch.mode ?? settings.mode,
      microCompaction: patch.microCompaction ?? settings.microCompaction,
      ...(stored?.hardLimitPercent !== undefined ? { hardLimitPercent: stored.hardLimitPercent } : {}),
    };
    void compactionSettings.setValue(next).catch((err) => {
      console.warn('[compaction] update settings failed:', err);
      toast.error(t('errors.compactionSettingsSaveFailed'));
    });
  };

  return (
    <SettingsGroup title={t('settings.chat.groups.compaction')}>
      <SettingsCard>
        <SettingsRow
          htmlFor="compaction-auto"
          title={t('settings.chat.compaction.auto.label')}
          description={t('settings.chat.compaction.auto.hint')}
          control={
            <Switch
              id="compaction-auto"
              checked={settings.enabled}
              disabled={!loaded}
              onCheckedChange={(enabled) => write({ ...settings, enabled })}
            />
          }
        />
        {loaded && settings.enabled && (
          <>
            <SettingsRow
              layout="responsive"
              labelId={modeLabelId}
              title={t('settings.chat.compaction.mode.label')}
              description={
                settings.mode === 'ask'
                  ? t('settings.chat.compaction.mode.askHint', [String(settings.hardLimitPercent)])
                  : t('settings.chat.compaction.mode.autoHint')
              }
              descriptionId={modeHintId}
              control={
                <SettingsChipRadioGroup
                  value={settings.mode}
                  options={COMPACTION_MODE_OPTIONS}
                  onChange={(mode) => write({ ...settings, mode })}
                  labelId={modeLabelId}
                  describedBy={modeHintId}
                />
              }
            />
            <CompactionThresholdRow
              percent={settings.thresholdPercent}
              onCommit={(thresholdPercent) => write({ ...settings, thresholdPercent })}
            />
            <SettingsRow
              htmlFor="compaction-micro"
              title={t('settings.chat.compaction.micro.label')}
              description={t('settings.chat.compaction.micro.hint')}
              control={
                <Switch
                  id="compaction-micro"
                  checked={settings.microCompaction}
                  onCheckedChange={(microCompaction) => write({ ...settings, microCompaction })}
                />
              }
            />
            <SettingsRow
              title={t('settings.chat.compaction.model.label')}
              description={t('settings.chat.compaction.model.hint')}
              control={
                <ModelSelector
                  activeModel={model}
                  configuredProviders={providers}
                  customProviders={customProviderList}
                  onSelect={(provider, modelId) => setModel({ provider, modelId })}
                  inheritOption={{
                    label: t('settings.chat.compaction.model.followMain'),
                    onSelect: () => setModel(null),
                  }}
                />
              }
            />
          </>
        )}
      </SettingsCard>
    </SettingsGroup>
  );
}

const FOLLOW_UP_OPTIONS: RadioOption<FollowUpDelivery>[] = [
  { value: 'queue', getLabel: () => t('settings.chat.followUp.queue') },
  { value: 'steer', getLabel: () => t('settings.chat.followUp.steer') },
];

/** 「任务运行中发送消息」：发送按钮默认排队还是插话。 */
function FollowUpDeliveryPanel() {
  const labelId = useId();
  const hintId = useId();
  // undefined = 还没读出来，期间禁用、不让操作
  const [delivery] = useStorageItem(followUpDelivery, undefined);
  // 直接写 storage、由 watch 推回界面（同 SearchEnginesPanel）：写失败时选项不会停在假状态
  const write = (next: FollowUpDelivery) => {
    void followUpDelivery.setValue(next).catch((err) => {
      console.warn('[chat] update follow-up delivery failed:', err);
      toast.error(t('errors.followUpSettingSaveFailed'));
    });
  };

  return (
    <SettingsRow
      layout="responsive"
      labelId={labelId}
      title={t('settings.chat.followUp.label')}
      description={t('settings.chat.followUp.hint')}
      descriptionId={hintId}
      control={
        <SettingsChipRadioGroup
          value={delivery ?? 'queue'}
          options={FOLLOW_UP_OPTIONS}
          onChange={write}
          labelId={labelId}
          describedBy={hintId}
          disabled={delivery === undefined}
        />
      }
    />
  );
}

type VirtualShellMode = 'readwrite' | 'strictReadOnly';

const VIRTUAL_SHELL_MODE_OPTIONS: RadioOption<VirtualShellMode>[] = [
  { value: 'readwrite', getLabel: () => t('settings.chat.virtualShell.mode.readwrite') },
  { value: 'strictReadOnly', getLabel: () => t('settings.chat.virtualShell.mode.strictReadOnly') },
];

function shellCommandGroupLabel(id: ShellCommandGroupId): string {
  switch (id) {
    case 'search':
      return t('settings.chat.virtualShell.reference.groups.search');
    case 'transform':
      return t('settings.chat.virtualShell.reference.groups.transform');
    case 'inspect':
      return t('settings.chat.virtualShell.reference.groups.inspect');
    case 'files':
      return t('settings.chat.virtualShell.reference.groups.files');
    case 'encode':
      return t('settings.chat.virtualShell.reference.groups.encode');
    case 'utilities':
      return t('settings.chat.virtualShell.reference.groups.utilities');
    case 'cebian':
      return t('settings.chat.virtualShell.reference.groups.cebian');
    default:
      return assertNever(id);
  }
}

/**
 * 「虚拟 Shell 沙箱」区块：总开关 + 运行模式（读写 / 严格只读）+ 可展开的隐私边界与内置离线命令速查。
 *
 * 沿用 `CompactionPanel` 的水合守卫与直接写入模式：读取完成前禁用交互，写入直达 storage 并由 watch
 * 推回真实持久化值，避免写失败时界面停留在假状态。命令速查引用纯静态清单 `SHELL_COMMAND_GROUPS`，
 * 不引入 `just-bash/browser`，防止设置页打包体积膨胀。
 */
function VirtualShellPanel() {
  const modeLabelId = useId();
  const modeHintId = useId();
  const referenceBodyId = useId();
  const [stored] = useStorageItem(virtualShellSettings, undefined);
  const loaded = stored !== undefined;
  const settings = resolveVirtualShellSettings(stored);
  const [referenceOpen, setReferenceOpen] = useState(false);
  const mountedRef = useRef(true);
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 串行读改写，防止连续快速切换模式与总开关（或跨窗口并发写入）彼此覆盖，且卸载后不弹残留 toast。
  const write = (patch: Partial<VirtualShellSettings>) => {
    if (!loaded) return;
    const save = async () => {
      const current = resolveVirtualShellSettings(await virtualShellSettings.getValue());
      const next: VirtualShellSettings = {
        enabled: patch.enabled ?? current.enabled,
        strictReadOnly: patch.strictReadOnly ?? current.strictReadOnly,
      };
      await virtualShellSettings.setValue(next);
    };
    const task = writeChainRef.current.then(async () => {
      const locks = globalThis.navigator?.locks;
      if (locks) {
        await locks.request('cebian:virtual-shell-settings', save);
      } else {
        await save();
      }
    });
    writeChainRef.current = task.catch(() => {});
    void task.catch((err) => {
      console.warn('[virtual-shell] update settings failed:', err);
      if (mountedRef.current) {
        toast.error(t('errors.virtualShellSettingsSaveFailed'));
      }
    });
  };

  return (
    <SettingsGroup
      title={t('settings.chat.groups.virtualShell')}
      id="virtual-shell-settings"
    >
      <SettingsCard>
        <SettingsRow
          htmlFor="virtual-shell-enabled"
          title={t('settings.chat.virtualShell.enabled.label')}
          description={t('settings.chat.virtualShell.enabled.hint')}
          control={
            <Switch
              id="virtual-shell-enabled"
              checked={settings.enabled}
              disabled={!loaded}
              onCheckedChange={(enabled) => write({ enabled })}
            />
          }
        />
        {loaded && settings.enabled && (
          <SettingsRow
            layout="stack"
            labelId={modeLabelId}
            title={t('settings.chat.virtualShell.mode.label')}
            description={
              settings.strictReadOnly
                ? t('settings.chat.virtualShell.mode.strictReadOnlyHint')
                : t('settings.chat.virtualShell.mode.readwriteHint')
            }
            descriptionId={modeHintId}
          >
            <SettingsChipRadioGroup
              value={settings.strictReadOnly ? 'strictReadOnly' : 'readwrite'}
              options={VIRTUAL_SHELL_MODE_OPTIONS}
              onChange={(mode) => write({ strictReadOnly: mode === 'strictReadOnly' })}
              labelId={modeLabelId}
              describedBy={modeHintId}
            />
          </SettingsRow>
        )}
        <div className="p-3.5">
          <button
            type="button"
            aria-expanded={referenceOpen}
            aria-controls={referenceOpen ? referenceBodyId : undefined}
            data-testid="virtual-shell-reference-toggle"
            onClick={() => setReferenceOpen((open) => !open)}
            className="flex w-full items-center justify-between gap-2 rounded-sm text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
          >
            <span className="flex items-center gap-1.5">
              <ShieldCheck className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span>{t('settings.chat.virtualShell.reference.toggle')}</span>
            </span>
            <ChevronRight
              className={`size-3.5 shrink-0 text-muted-foreground/60 transition-transform duration-150 ${referenceOpen ? 'rotate-90' : ''}`}
              aria-hidden="true"
            />
          </button>

          {referenceOpen && (
            <div
              id={referenceBodyId}
              data-testid="virtual-shell-reference-body"
              className="mt-3 space-y-3 border-t border-border/60 pt-3 text-xs"
            >
              <div className="space-y-1.5">
                <div className="font-medium text-foreground">
                  {t('settings.chat.virtualShell.reference.privacyTitle')}
                </div>
                <ul className="list-disc space-y-1 pl-4 leading-relaxed text-muted-foreground">
                  <li>{t('settings.chat.virtualShell.reference.privacyWorkspace')}</li>
                  <li>{t('settings.chat.virtualShell.reference.privacyNoHost')}</li>
                  <li>{t('settings.chat.virtualShell.reference.privacyOffline')}</li>
                  <li>{t('settings.chat.virtualShell.reference.privacyProtected')}</li>
                </ul>
              </div>

              <div className="space-y-2">
                <div className="font-medium text-foreground">
                  {t('settings.chat.virtualShell.reference.commandsTitle')}
                </div>
                <div className="grid gap-2 @min-[30rem]:grid-cols-2">
                  {SHELL_COMMAND_GROUPS.map((group) => (
                    <div
                      key={group.id}
                      className="space-y-1.5 rounded-md border border-border/60 bg-muted/35 p-2.5"
                    >
                      <div className="text-[0.72rem] font-medium text-foreground/90">
                        {shellCommandGroupLabel(group.id)}
                      </div>
                      <div dir="ltr" className="flex flex-wrap gap-1">
                        {group.commands.map((cmd) => (
                          <code
                            key={cmd}
                            className="rounded border border-border/60 bg-background/70 px-1.5 py-px font-mono text-[0.68rem] text-muted-foreground"
                          >
                            {cmd}
                          </code>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
                <p className="text-[0.72rem] leading-relaxed text-muted-foreground">
                  {t('settings.chat.virtualShell.reference.syntaxNote')}
                </p>
              </div>
            </div>
          )}
        </div>
      </SettingsCard>
    </SettingsGroup>
  );
}

const CLOSE_BEHAVIOR_OPTIONS: RadioOption<SidePanelCloseBehavior>[] = [
  { value: 'continue', getLabel: () => t('settings.chat.closeBehavior.continue') },
  { value: 'abort', getLabel: () => t('settings.chat.closeBehavior.abort') },
];

/** 「关闭侧边栏时」：运行中的普通对话继续在后台完成，或立即中断（自动任务始终豁免）。 */
function CloseBehaviorPanel() {
  const labelId = useId();
  const hintId = useId();
  // undefined = 还没读出来，期间禁用、不让操作
  const [rawBehavior] = useStorageItem(sidepanelCloseBehavior, undefined);
  const behavior = resolveSidePanelCloseBehavior(rawBehavior);
  // 直接写 storage、由 watch 推回界面（同 FollowUpDeliveryPanel）：写失败时选项不会停在假状态
  const write = (next: SidePanelCloseBehavior) => {
    void sidepanelCloseBehavior.setValue(next).catch((err) => {
      console.warn('[chat] update sidepanel close behavior failed:', err);
      toast.error(t('errors.closeBehaviorSettingSaveFailed'));
    });
  };

  return (
    <SettingsRow
      layout="responsive"
      labelId={labelId}
      title={t('settings.chat.closeBehavior.label')}
      description={t('settings.chat.closeBehavior.hint')}
      descriptionId={hintId}
      control={
        <SettingsChipRadioGroup
          value={behavior}
          options={CLOSE_BEHAVIOR_OPTIONS}
          onChange={write}
          labelId={labelId}
          describedBy={hintId}
          disabled={rawBehavior === undefined}
        />
      }
    />
  );
}

/**
 * 「对话」主面板：每次对话怎么运作。这些配置都只影响对话本身，故合为一节：
 * - 自定义指引：追加到系统提示词末尾的用户规则。
 * - 上下文压缩：总开关 + 触发阈值 + 压缩专用模型，见 `CompactionPanel`。
 * - 自动标题：首轮结束后用一次短补全替换默认标题（可关；model null = 跟随对话主模型）。
 * - 任务运行中发送消息：发送按钮默认排队还是插话，见 `FollowUpDeliveryPanel`。
 * - 关闭侧边栏时：运行中普通对话后台继续或立即中断，见 `CloseBehaviorPanel`。
 * - 虚拟 Shell 沙箱：总开关、读写/严格只读模式与隐私边界/命令速查，见 `VirtualShellPanel`。
 * - 联网搜索：`web_search` 工具用哪些引擎、按什么顺序回退。
 */
function ChatPanel({ onEditEngine }: { onEditEngine: (id: string) => void }) {
  const [showPages, setShowPages] = useStorageItem(showConversationPages, true);
  const [currentInstructions, setCurrentInstructions] = useStorageItem(userInstructionsStorage, '');
  // undefined = storage 还没读出来。这一帧不能让开关可操作：拿默认值整对象回写会把用户已选的
  // 标题模型抹掉（同 SearchEnginesPanel 的守卫）。归一化交给 resolveAutoTitleSettings。
  const [autoTitleRaw, setAutoTitle] = useStorageItem(autoTitleSettings, undefined);
  const [suggestionsRaw, setSuggestions] = useStorageItem(followUpSettings, undefined);
  const generationOptions = [
    { id: 'auto-title-enabled', label: t('settings.chat.autoTitle.label'), hint: t('settings.chat.autoTitle.hint'), modelLabel: t('settings.chat.autoTitle.model'), loaded: autoTitleRaw !== undefined, value: resolveAutoTitleSettings(autoTitleRaw), save: setAutoTitle },
    { id: 'follow-up-suggestions-enabled', label: t('settings.chat.suggestions.label'), hint: t('settings.chat.suggestions.hint'), modelLabel: t('settings.chat.suggestions.model'), loaded: suggestionsRaw !== undefined, value: resolveFollowUpSettings(suggestionsRaw), save: setSuggestions },
  ];
  const [providers] = useStorageItem(providerCredentials, {});
  const [customProviderList] = useStorageItem(customProvidersStorage, []);

  return (
    <SettingsPage>
      <SettingsHeader title={t('settings.chat.title')} />

      <SettingsGroup
        htmlFor="user-instructions"
        title={t('settings.chat.instructions.label')}
        action={
          <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
            {currentInstructions.length} / 2000
          </span>
        }
      >
        <SettingsCard divided={false}>
          <SettingsRow
            layout="stack"
            description={t('settings.chat.instructions.hint')}
            descriptionId="user-instructions-hint"
          >
            <Textarea
              id="user-instructions"
              aria-describedby="user-instructions-hint"
              value={currentInstructions}
              onChange={(e) => setCurrentInstructions(e.target.value)}
              placeholder={t('settings.chat.instructions.placeholder')}
              rows={5}
              maxLength={2000}
              className="min-h-36 max-h-80 overflow-y-auto text-xs leading-relaxed"
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsGroup>

      <CompactionPanel />

      <SettingsGroup title={t('settings.chat.groups.behavior')}>
        <SettingsCard>
          {generationOptions.map(({ id, label, hint, modelLabel, loaded, value, save }) => (
            <SettingsRow
              key={id}
              htmlFor={id}
              title={label}
              description={hint}
              control={
                <Switch
                  id={id}
                  checked={value.enabled}
                  disabled={!loaded}
                  onCheckedChange={(enabled) => save({ ...value, enabled })}
                />
              }
            >
              {loaded && value.enabled && (
                <div className="flex items-center justify-between gap-4 rounded-[8px] border border-border/70 bg-muted/40 px-3 py-2">
                  <span className="text-xs font-medium text-muted-foreground">{modelLabel}</span>
                  <div className="shrink-0">
                    <ModelSelector
                      activeModel={value.model}
                      configuredProviders={providers}
                      customProviders={customProviderList}
                      onSelect={(provider, modelId) => save({ ...value, model: { provider, modelId } })}
                      inheritOption={{
                        label: t('settings.chat.autoTitle.followMain'),
                        onSelect: () => save({ ...value, model: null }),
                      }}
                    />
                  </div>
                </div>
              )}
            </SettingsRow>
          ))}

          <SettingsRow
            htmlFor="show-conversation-pages"
            title={t('chat.composer.pages.setting')}
            control={
              <Switch id="show-conversation-pages" checked={showPages} onCheckedChange={setShowPages} />
            }
          />

          <FollowUpDeliveryPanel />
          <CloseBehaviorPanel />
        </SettingsCard>
      </SettingsGroup>

      <VirtualShellPanel />

      <SearchEnginesPanel onEditEngine={onEditEngine} />
    </SettingsPage>
  );
}

/** 编辑页的「新建」占位段：URL 里出现 `engine/new` 表示还没落库的新引擎。 */
const NEW_ENGINE_SEGMENT = 'new';

/** 按 id 从配置取出可编辑草稿；引擎不存在返回 null。 */
function draftFor(config: SearchEnginesConfig, engineId: string): SearchEngineDraft | null {
  const engine = findSearchEngine(config, engineId);
  if (!engine) return null;
  return {
    id: engine.id,
    kind: engine.kind,
    name: engine.name,
    urlTemplate: engine.urlTemplate,
    extract: engine.extract,
    when: engine.when ?? '',
  };
}

/**
 * 编辑页：按 id 从配置取出草稿（`new` 则起一份预填模板的草稿），保存后回列表。
 *
 * 草稿必须等 storage **真正加载完**再生成：`useStorageItem` 首帧给的是 fallback（这里传
 * undefined 正好当作「还没加载」的信号），拿它建草稿会让已有引擎查不到、已有覆盖层被
 * 空值覆盖。故 `undefined` 期间什么都不做，加载完只初始化一次。
 */
function EngineEditorRoute({ engineId, onBack }: { engineId: string; onBack: () => void }) {
  const [stored] = useStorageItem(searchEnginesConfig, undefined);
  const [initial, setInitial] = useState<SearchEngineDraft | null>(null);
  const [gone, setGone] = useState(false);
  const [saving, setSaving] = useState(false);
  // 写入是异步的，期间用户可能已经离开这个路由；卸载后就不该再导航、弹 toast 或改状态。
  // setup 里要重新置 true：StrictMode 会 setup → cleanup → setup 跑一遍，否则标记卡在 false。
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loaded = stored !== undefined;

  useEffect(() => {
    if (!loaded || initial || gone) return;
    const config = resolveSearchEnginesConfig(stored);
    const draft = engineId === NEW_ENGINE_SEGMENT ? newSearchEngineDraft(config) : draftFor(config, engineId);
    if (draft) setInitial(draft);
    else setGone(true);
  }, [loaded, stored, engineId, initial, gone]);

  // 引擎不存在（多端删除 / 手改数据 / 陈旧链接）：回列表。导航放 effect 里做，
  // render 期调 navigate 会触发 React 的「渲染时更新另一个组件」告警。
  useEffect(() => {
    if (gone) onBack();
  }, [gone, onBack]);

  if (!initial) return null;

  const handleSave = async (draft: SearchEngineDraft) => {
    setSaving(true);
    try {
      const saved = await updateSearchEngines(current => {
        // 在锁内确认自定义引擎仍存在，避免覆盖并发排序或复活已删除的引擎。
        if (draft.kind === 'custom' && engineId !== NEW_ENGINE_SEGMENT &&
          !current.custom.some(e => e.id === draft.id)) return current;
        return saveSearchEngineDraft(current, draft);
      });
      if (!mountedRef.current) return;
      if (!saved) toast.error(t('errors.searchEngineGone'));
      onBack();
    } catch (err) {
      // 写入失败就留在编辑页，别把用户刚填的内容随卸载一起丢掉。
      console.warn('[search] save engine failed:', err);
      if (mountedRef.current) toast.error(t('errors.searchEngineSaveFailed'));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return <SearchEngineEditor initial={initial} saving={saving} onSave={handleSave} onBack={onBack} />;
}

/**
 * ChatSection — 「对话」设置（挂在 `chat/*`）。主面板与单个搜索引擎的编辑页是同一个
 * section 的两个视图，用子路由切换而不是弹窗：侧边栏窄，脚本编辑器需要整幅宽度；
 * 设置导航刻意不为编辑页新增 tab。
 */
export function ChatSection() {
  const { basePath } = useOutletContext<SettingsOutletContext>();
  const params = useParams();
  const navigate = useNavigate();

  const splat = params['*'] ?? '';
  const editingId = splat.startsWith('engine/') ? splat.slice('engine/'.length) : null;

  const backToList = useCallback(() => {
    navigate(`${basePath}/chat`, { replace: true });
  }, [basePath, navigate]);

  const editEngine = useCallback(
    (id: string) => {
      navigate(`${basePath}/chat/engine/${id}`, { replace: true });
    },
    [basePath, navigate],
  );

  if (editingId) {
    // key：切换编辑对象时重建组件，让草稿的初始值重新求值。
    return <EngineEditorRoute key={editingId} engineId={editingId} onBack={backToList} />;
  }
  return <ChatPanel onEditEngine={editEngine} />;
}
