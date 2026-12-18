import { useStorageItem } from '@/hooks/useStorageItem';
import { useMCPCatalog } from '@/hooks/useMCPCatalog';
import { mcpServers } from '@/lib/persistence/storage';
import { MCPServerCatalog } from '@/components/settings/mcp/MCPServerCatalog';
import { MCPSetupForm } from '@/components/settings/mcp/MCPSetupForm';
import { MCPEmptyState } from '@/components/settings/mcp/MCPSectionHeading';
import { BrowserMcpSettings } from '@/components/settings/mcp/BrowserMcpSettings';
import {
  SettingsCard,
  SettingsHeader,
  SettingsPage,
} from '@/components/settings/SettingsPrimitives';
import { t } from '@/lib/i18n';

export function MCPSection() {
  const [servers, , configReadFailed, configLoading] = useStorageItem(mcpServers, []);
  const { catalog, statuses, loading, failed, statusFailed, reload } = useMCPCatalog(servers);

  return (
    <SettingsPage>
      <SettingsHeader title={t('settings.mcp.title')} description={t('settings.mcp.description')} />

      <div className="space-y-3">
        <MCPSetupForm onSaved={reload} />

        {configReadFailed ? (
          <SettingsCard divided={false} padded>
            <p role="status" className="text-xs text-muted-foreground">{t('errors.mcpCatalogUnavailable')}</p>
          </SettingsCard>
        ) : configLoading ? (
          <SettingsCard divided={false} padded>
            <p role="status" className="text-xs text-muted-foreground">{t('common.loading')}</p>
          </SettingsCard>
        ) : servers.length === 0 ? (
          <MCPEmptyState title={t('settings.mcp.empty.title')} hint={t('settings.mcp.empty.hint')} />
        ) : (
          <MCPServerCatalog servers={servers} catalog={catalog} statuses={statuses} statusFailed={statusFailed} onVerified={reload}
            readNotice={failed ? t('errors.mcpCatalogUnavailable') : loading ? t('common.loading') : undefined} />
        )}
      </div>

      <BrowserMcpSettings />
    </SettingsPage>
  );
}
