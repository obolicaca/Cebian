import { useStorageItem } from '@/hooks/useStorageItem';
import { mcpServers } from '@/lib/persistence/storage';
import { MCPServerCard } from '@/components/settings/mcp/MCPServerCard';
import { MCPServerAddForm } from '@/components/settings/mcp/MCPServerForm';
import { MCPEmptyState, MCPSectionHeading } from '@/components/settings/mcp/MCPSectionHeading';
import { BrowserMcpSettings } from '@/components/settings/mcp/BrowserMcpSettings';
import { t } from '@/lib/i18n';

/**
 * MCPSection — manage MCP server configurations.
 *
 * v1: list / add / edit / enable / disable / delete servers.
 * Connection lifecycle is handled by the background `MCPManager`; this
 * section only edits storage and reads status.
 */
export function MCPSection() {
  const [servers] = useStorageItem(mcpServers, []);

  return (
    <div className="flex-1 overflow-y-auto p-6 space-y-6">
      <MCPSectionHeading title={t('settings.mcp.title')} description={t('settings.mcp.description')} />

      {servers.length === 0 ? (
        <MCPEmptyState title={t('settings.mcp.empty.title')} hint={t('settings.mcp.empty.hint')} />
      ) : (
        <div className="space-y-2">
          {servers.map((s) => (
            <MCPServerCard key={s.id} server={s} />
          ))}
        </div>
      )}

      <MCPServerAddForm />
      <BrowserMcpSettings />
    </div>
  );
}
