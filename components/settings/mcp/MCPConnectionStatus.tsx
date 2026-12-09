import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import type { ServerStatus } from '@/lib/mcp/manager';

function describe(status: ServerStatus | undefined) {
  if (!status) return t('settings.mcp.status.notRecorded');
  if (status.breaker === 'OPEN') return t('settings.mcp.status.circuitOpen');
  if (status.breaker === 'HALF_OPEN') return t('settings.mcp.status.probing');
  return status.connected ? t('settings.mcp.status.connected') : t('settings.mcp.status.disconnected');
}

function MCPConnectionStatus({ serverId }: { serverId: string }) {
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState('');
  async function inspect() {
    setBusy(true);
    try {
      const map = await chrome.runtime.sendMessage({ type: 'mcp_status' }) as Record<string, ServerStatus>;
      const status = Object.hasOwn(map, serverId) ? map[serverId] : undefined;
      setReport([describe(status), status?.lastError && t('settings.mcp.status.lastError', [status.lastError.message])].filter(Boolean).join(' · '));
    } catch { setReport(t('errors.mcpStatusUnavailable')); }
    finally { setBusy(false); }
  }
  return (
    <div className="mt-3 flex flex-col items-start gap-1">
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void inspect()}>{t('settings.mcp.actions.inspectStatus')}</Button>
      <p role="status" className="break-words text-xs text-muted-foreground">{busy ? t('common.loading') : report}</p>
    </div>
  );
}

export { MCPConnectionStatus };
