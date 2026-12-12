import { useStorageItem } from '@/hooks/useStorageItem';
import { useMCPCatalog } from '@/hooks/useMCPCatalog';
import { mcpServers } from '@/lib/persistence/storage';
import { MCPServerCatalog } from '@/components/settings/mcp/MCPServerCatalog';
import { MCPSetupForm } from '@/components/settings/mcp/MCPSetupForm';
import { MCPEmptyState, MCPSectionHeading } from '@/components/settings/mcp/MCPSectionHeading';
import { BrowserMcpSettings } from '@/components/settings/mcp/BrowserMcpSettings';
import { t } from '@/lib/i18n';

export function MCPSection() {
  const [servers, , configReadFailed, configLoading] = useStorageItem(mcpServers, []);
  const { catalog, statuses, loading, failed, statusFailed, reload } = useMCPCatalog(servers);

  return (
    <div className="flex flex-1 flex-col gap-6 overflow-y-auto p-6">
      <MCPSectionHeading title={t('settings.mcp.title')} description={t('settings.mcp.description')} />

      <MCPSetupForm onSaved={reload} />

      {configReadFailed ? <p role="status">{t('errors.mcpCatalogUnavailable')}</p> : configLoading ? (
        <p role="status">{t('common.loading')}</p>
      ) : servers.length === 0 ? (
        <MCPEmptyState title={t('settings.mcp.empty.title')} hint={t('settings.mcp.empty.hint')} />
      ) : (
        <MCPServerCatalog servers={servers} catalog={catalog} statuses={statuses} statusFailed={statusFailed} onVerified={reload}
          readNotice={failed ? t('errors.mcpCatalogUnavailable') : loading ? t('common.loading') : undefined} />
      )}

      <BrowserMcpSettings />
    </div>
  );
}
