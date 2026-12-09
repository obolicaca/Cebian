import { useId } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import type { MCPServerConfig } from '@/lib/persistence/storage';
import { setMCPServerEnabled, removeMCPServer } from '@/lib/mcp/store';
import { webMcpOrigin } from '@/lib/mcp/browser-sources';
import { MCPConnectionStatus } from './MCPConnectionStatus';
import type { MCPCatalogEntry } from '@/lib/mcp/catalog';
import { showConfirm } from '@/lib/ui/dialog';
import { getDisplayLanguage, t } from '@/lib/i18n';

interface MCPServerCardProps {
  server: MCPServerConfig;
  snapshot?: MCPCatalogEntry;
  matches?: MCPCatalogEntry['tools'];
  searching?: boolean;
  readNotice?: string;
  onEdit?: () => void;
}

export function MCPServerCard({ server, snapshot, matches = snapshot?.tools, searching = false, readNotice, onEdit }: MCPServerCardProps) {
  const headingId = useId();
  const verified = snapshot && new Date(snapshot.fetchedAt);

  const handleToggle = async (enabled: boolean) => {
    try {
      await setMCPServerEnabled(server.id, enabled);
    } catch (err) {
      console.error('[mcp] failed to toggle server:', err);
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async () => {
    const ok = await showConfirm({
      title: t('settings.mcp.actions.deleteConfirmTitle'),
      description: t('settings.mcp.actions.deleteConfirmDescription', [server.name]),
      destructive: true,
      confirmText: t('common.delete'),
    });
    if (!ok) return;
    try {
      await removeMCPServer(server.id);
    } catch (err) {
      console.error('[mcp] failed to remove server:', err);
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section aria-labelledby={headingId} className="rounded-lg border p-3">
      <Accordion type="single" collapsible defaultValue={searching ? server.id : undefined} key={searching ? 'search' : 'browse'}>
        <AccordionItem value={server.id}>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
            <AccordionTrigger className="min-w-0 items-center gap-2 py-1">
              <span id={headingId} className="truncate" title={server.name}>{server.name}</span>
            </AccordionTrigger>
            <div className="flex shrink-0 items-center gap-1">
              <Switch checked={server.enabled} onCheckedChange={handleToggle} aria-label={t('settings.mcp.actions.toggle')} />
              <Button variant="ghost" size="icon" className="size-7" disabled={!onEdit} onClick={onEdit} aria-label={t('settings.mcp.actions.edit')}>
                <Pencil />
              </Button>
              <Button variant="ghost" size="icon" className="size-7" onClick={handleDelete} aria-label={t('settings.mcp.actions.delete')}>
                <Trash2 />
              </Button>
            </div>
          </div>
          <div className="my-2 flex flex-wrap items-center gap-2">
            <Badge variant="outline">{server.transport.type}</Badge>
            {!server.enabled && <Badge variant="secondary">{t('settings.mcp.status.disabled')}</Badge>}
            {snapshot?.stale && <Badge variant="secondary">{t('settings.mcp.catalog.historical')}</Badge>}
            <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{webMcpOrigin(server.transport.url)}</span>
          </div>
          {snapshot && verified ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span>{t('settings.mcp.catalog.discovered', snapshot.tools.length)}</span>
              <span>{t('settings.mcp.catalog.modelVisibleCount', [String(snapshot.tools.filter(tool => tool.modelVisible).length)])}</span>
              <time dateTime={verified.toISOString()}>{t('settings.mcp.catalog.verifiedAt', [verified.toLocaleString(getDisplayLanguage() || undefined)])}</time>
            </div>
          ) : <p className="text-xs text-muted-foreground">{readNotice ?? t('settings.mcp.catalog.unknown')}</p>}
          <AccordionContent className="pt-3 pb-0">
            {matches?.length ? (
              <ul className="flex flex-col gap-2">
                {matches.map(tool => (
                  <li key={tool.name} className="rounded-md bg-muted/40 p-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {tool.displayName && <span className="break-words">{tool.displayName}</span>}
                      <span className="break-all font-mono text-xs">{tool.name}</span>
                      <Badge variant="outline">{tool.modelVisible ? t('settings.mcp.catalog.modelVisible') : t('settings.mcp.catalog.appOnly')}</Badge>
                    </div>
                    {tool.description && <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">{tool.description}</p>}
                  </li>
                ))}
              </ul>
            ) : !readNotice && <p className="text-xs text-muted-foreground">{snapshot ? t('settings.mcp.browserSources.noTools') : t('settings.mcp.catalog.unknownHint')}</p>}
            {server.enabled && !readNotice && <MCPConnectionStatus key={server.updatedAt} serverId={server.id} />}
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </section>
  );
}
