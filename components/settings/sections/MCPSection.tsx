import { useStorageItem } from '@/hooks/useStorageItem';
import { useMCPCatalog } from '@/hooks/useMCPCatalog';
import { mcpServers } from '@/lib/persistence/storage';
import { MCPServerCatalog } from '@/components/settings/mcp/MCPServerCatalog';
import { MCPServerAddForm } from '@/components/settings/mcp/MCPServerForm';
import { MCPEmptyState, MCPSectionHeading } from '@/components/settings/mcp/MCPSectionHeading';
import { BrowserMcpSettings } from '@/components/settings/mcp/BrowserMcpSettings';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import { useState } from 'react';

export function MCPSection() {
  const [servers, , configReadFailed] = useStorageItem(mcpServers, []);
  const { catalog, loading, failed, reload } = useMCPCatalog(servers);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  async function connect(reauthorize: boolean) {
    setBusy(true);
    setNotice('');
    try {
      const result = await chrome.runtime.sendMessage({ type: 'mcp_connect_qwennote', reauthorize });
      setNotice(result?.status === 'connected' ? t('settings.mcp.qwennote.connected', [String(result.tools.length)])
        : result?.status === 'authorized_discovery_failed' ? t('errors.qwennote.discoveryFailed') : t('errors.qwennote.notAuthorized'));
    } catch { setNotice(t('errors.qwennote.backgroundUnavailable')); }
    finally { setBusy(false); reload(); }
  }

  return (
    <div className="flex flex-1 flex-col gap-6 overflow-y-auto p-6">
      <MCPSectionHeading title={t('settings.mcp.title')} description={t('settings.mcp.description')} />

      {configReadFailed ? <p role="status">{t('errors.mcpCatalogUnavailable')}</p> : servers.length === 0 ? (
        <MCPEmptyState title={t('settings.mcp.empty.title')} hint={t('settings.mcp.empty.hint')} />
      ) : (
        <MCPServerCatalog servers={servers} catalog={catalog}
          readNotice={failed ? t('errors.mcpCatalogUnavailable') : loading ? t('common.loading') : undefined} />
      )}

      <MCPServerAddForm />
      {import.meta.env.CHROME && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void connect(false)}>{t('settings.mcp.qwennote.connectReadOnly')}</Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void connect(true)}>{t('settings.mcp.qwennote.reopen')}</Button>
          {notice && <p role="status" className="w-full text-xs">{notice}</p>}
        </div>
      )}
      <Accordion type="single" collapsible>
        <AccordionItem value="browser-sources">
          <AccordionTrigger>{t('settings.mcp.browserSources.title')}</AccordionTrigger>
          <AccordionContent className="flex flex-col gap-4"><BrowserMcpSettings /></AccordionContent>
        </AccordionItem>
      </Accordion>
    </div>
  );
}
