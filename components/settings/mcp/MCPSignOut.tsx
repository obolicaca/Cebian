import { useEffect, useState } from 'react';
import { LogOut } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import { configVersion } from '@/lib/mcp/catalog-storage';
import type { MCPServerConfig } from '@/lib/persistence/storage';
import { showConfirm } from '@/lib/ui/dialog';

export function MCPSignOut({ server }: { server: MCPServerConfig }) {
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const id = server.id, version = configVersion(server);
  useEffect(() => {
    let current = true;
    void chrome.runtime.sendMessage({ type: 'mcp_session_status', serverId: id, version })
      .then(ok => { if (current) setActive(ok === true); }).catch(() => {});
    return () => { current = false; };
  }, [id, version]);
  if (!active) return null;
  async function signOut() {
    setBusy(true);
    try {
      if (!await showConfirm({ title: t('settings.mcp.logout.title', [server.name]), description: t('settings.mcp.logout.hint'), confirmText: t('settings.mcp.logout.action'), destructive: true })) return;
      if (!await chrome.runtime.sendMessage({ type: 'mcp_session_signout', serverId: id, version })) throw new Error();
      setActive(false); toast.success(t('settings.mcp.logout.done'));
    } catch { toast.error(t('settings.mcp.logout.failed')); }
    finally { setBusy(false); }
  }
  return <Button variant="ghost" size="sm" className="h-8 shrink-0 text-muted-foreground" disabled={busy} onClick={() => void signOut()}><LogOut />{t('settings.mcp.logout.action')}</Button>;
}
