import { useEffect, useState } from 'react';
import { FolderOpen, Loader2 } from 'lucide-react';
import { t } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import { BackupPanel } from '@/components/settings/backup/BackupPanel';
import {
  SettingsCard,
  SettingsGroup,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  SettingsValueBadge,
} from '@/components/settings/SettingsPrimitives';
import { vfs } from '@/lib/persistence/vfs';
import { formatBytes } from '@/lib/utils';

function openFileBrowser(): void {
  const url = browser.runtime.getURL('/vfs.html' as never) + '#/workspaces';
  void browser.tabs.create({ url });
}

/**
 * DataSection — 「数据」设置：我的东西存在哪、怎么带走。
 *
 * - 备份与恢复（`BackupPanel`）：动作，导出 / 导入。
 * - 本机存储：状态，显示虚拟文件系统（VFS）已用空间，并提供按钮在新标签打开文件浏览器
 *   （落到 `/workspaces`，即按会话标题翻译后的文档列表）。VFS 浏览器本身是只读的，
 *   这里刻意不提供删除 / 清空——需要导出时用浏览器自带的下载。
 */
export function DataSection() {
  // null = 计算中；number = 已用字节数；'error' = 计算失败（与「空」区分，避免误报 0 B）。
  const [usage, setUsage] = useState<number | 'error' | null>(null);

  useEffect(() => {
    let alive = true;
    // 递归累加全树文件大小（lightning-fs 的 du），进入本节时算一次。
    vfs.du('/').then(
      (bytes) => { if (alive) setUsage(bytes); },
      () => { if (alive) setUsage('error'); },
    );
    return () => { alive = false; };
  }, []);

  return (
    <SettingsPage>
      <SettingsHeader title={t('settings.data.title')} />

      <BackupPanel />

      <SettingsGroup title={t('settings.data.storage.title')}>
        <SettingsCard>
          <SettingsRow
            title={t('settings.data.storage.used')}
            control={
              usage === null ? (
                <Loader2 className="size-4 animate-spin text-muted-foreground" />
              ) : usage === 'error' ? (
                <span className="text-xs text-muted-foreground">{t('settings.data.storage.usedError')}</span>
              ) : (
                <SettingsValueBadge ariaHidden={false}>{formatBytes(usage)}</SettingsValueBadge>
              )
            }
          />
          <SettingsRow
            layout="responsive"
            description={t('settings.data.storage.description')}
            control={
              <Button variant="outline" size="sm" onClick={openFileBrowser}>
                <FolderOpen className="size-3.5" />
                {t('settings.data.storage.openBrowser')}
              </Button>
            }
          />
        </SettingsCard>
      </SettingsGroup>
    </SettingsPage>
  );
}
