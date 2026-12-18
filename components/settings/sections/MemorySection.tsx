import { useRef } from 'react';
import type { FileWorkspaceHandle } from './FileWorkspace';
import { MarkdownFileManager } from './MarkdownFileManager';
import { ModelSelector } from '@/components/chat/ModelSelector';
import { CEBIAN_MEMORIES_DIR } from '@/lib/persistence/vfs-paths';
import {
  memorySettings,
  memoryOrganizeState,
  resolveOrganizeSettings,
  providerCredentials,
  customProviders,
  type MemorySettings,
  type ModelIdentity,
} from '@/lib/persistence/storage';
import { useStorageItem } from '@/hooks/useStorageItem';
import { useMemoryOrganize } from '@/hooks/useMemoryOrganize';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SettingsCard, SettingsRow } from '@/components/settings/SettingsPrimitives';
import { getUiLanguage, t } from '@/lib/i18n';

const MEMORY_TEMPLATE = () => `---
name: new-memory
description: ""
type: user
---

${t('settings.memory.newBody')}
`;

/**
 * 整理控制区：手动「整理」按钮 + 整理用模型选择 + 上次整理结果。
 * 只在记忆开启时渲染。用户配置读 / 写 memorySettings.organize；运行结果读 memoryOrganizeState。
 */
function OrganizeControls({
  settings,
  setSettings,
  onOrganized,
}: {
  settings: MemorySettings;
  setSettings: (s: MemorySettings) => void;
  onOrganized: () => void;
}) {
  const organize = resolveOrganizeSettings(settings);
  const [state] = useStorageItem(memoryOrganizeState, {});
  const [providers] = useStorageItem(providerCredentials, {});
  const [customProviderList] = useStorageItem(customProviders, []);
  const { running, trigger } = useMemoryOrganize(onOrganized);

  const setModel = (model: ModelIdentity | undefined) =>
    setSettings({ ...settings, organize: { ...organize, model } });
  const setAuto = (auto: boolean) =>
    setSettings({ ...settings, organize: { ...organize, auto } });
  const setIntervalDays = (intervalDays: number) =>
    setSettings({ ...settings, organize: { ...organize, intervalDays } });
  const setMinNewMemories = (minNewMemories: number) =>
    setSettings({ ...settings, organize: { ...organize, minNewMemories } });

  return (
    <SettingsCard className="mt-3.5">
      <SettingsRow
        title={
          <span className="inline-flex flex-wrap items-baseline gap-2">
            <span>{t('settings.memory.organize.title')}</span>
            {state.lastRunAt && (
              <span className="text-xs font-normal text-muted-foreground">
                {t('settings.memory.organize.lastRun', [new Date(state.lastRunAt).toLocaleString(getUiLanguage())])}
              </span>
            )}
          </span>
        }
        description={t('settings.memory.organize.hint')}
        control={
          <Button size="sm" variant="outline" disabled={running} onClick={trigger}>
            {running ? t('settings.memory.organize.running') : t('settings.memory.organize.button')}
          </Button>
        }
      />

      <SettingsRow
        title={t('settings.memory.organize.model')}
        control={
          <ModelSelector
            activeModel={organize.model ?? null}
            configuredProviders={providers}
            customProviders={customProviderList}
            onSelect={(provider, modelId) => setModel({ provider, modelId })}
            inheritOption={{
              label: t('settings.memory.organize.followActive'),
              onSelect: () => setModel(undefined),
            }}
          />
        }
      />

      <SettingsRow
        htmlFor="memory-organize-auto"
        title={t('settings.memory.organize.auto')}
        description={t('settings.memory.organize.autoHint')}
        control={
          <Switch
            id="memory-organize-auto"
            checked={organize.auto}
            onCheckedChange={setAuto}
          />
        }
      />

      {organize.auto && (
        <>
          <SettingsRow
            htmlFor="memory-organize-interval"
            title={t('settings.memory.organize.intervalLabel')}
            control={
              <Input
                id="memory-organize-interval"
                type="number"
                min={0}
                value={organize.intervalDays}
                onChange={(e) => {
                  const n = Math.floor(Number(e.target.value));
                  if (Number.isFinite(n)) setIntervalDays(Math.max(0, n));
                }}
                className="h-8 w-20 text-xs tabular-nums"
              />
            }
          />
          <SettingsRow
            htmlFor="memory-organize-threshold"
            title={t('settings.memory.organize.thresholdLabel')}
            control={
              <Input
                id="memory-organize-threshold"
                type="number"
                min={1}
                value={organize.minNewMemories}
                onChange={(e) => {
                  const n = Math.floor(Number(e.target.value));
                  if (Number.isFinite(n)) setMinNewMemories(Math.max(1, n));
                }}
                className="h-8 w-20 text-xs tabular-nums"
              />
            }
          />
        </>
      )}
    </SettingsCard>
  );
}

/**
 * MemorySection — 跨对话记忆管理页（/settings/memory[/*]）。
 *
 * 顶部一个总开关（memorySettings.enabled，默认关），下面复用 FileWorkspace 直接浏览 /
 * 查看 / 编辑 / 删除 ~/.cebian/memories/ 下的记忆文件——「全量可见可删」也是敏感信息的兜底。
 * 选中文件由 splat 路由驱动，URL 可分享、前进/后退连贯。
 */
export function MemorySection() {
  const [settings, setSettings] = useStorageItem(memorySettings, { enabled: false });
  const fileWsRef = useRef<FileWorkspaceHandle>(null);

  return (
    <div className="@container flex flex-1 min-h-0 flex-col">
      <div className="shrink-0 border-b border-border px-5 py-4 @min-[36rem]:px-6">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-base font-semibold tracking-tight">{t('settings.memory.title')}</h2>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{t('settings.memory.hint')}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Label htmlFor="memory-enabled" className="text-xs text-muted-foreground">
              {t('settings.memory.enable')}
            </Label>
            <Switch
              id="memory-enabled"
              checked={settings.enabled}
              onCheckedChange={(enabled) => setSettings({ ...settings, enabled, ...(!enabled && { followUpEpoch: crypto.randomUUID() }) })}
            />
          </div>
        </div>
        {settings.enabled && (
          <OrganizeControls
            settings={settings}
            setSettings={setSettings}
            onOrganized={() => fileWsRef.current?.refresh()}
          />
        )}
      </div>
      <MarkdownFileManager
        section="memory"
        directory={CEBIAN_MEMORIES_DIR}
        newFileTemplate={MEMORY_TEMPLATE()}
        workspaceRef={fileWsRef}
      />
    </div>
  );
}
