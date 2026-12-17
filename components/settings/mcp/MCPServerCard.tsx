import { useId, useState } from 'react';
import { Pencil, RefreshCw, Trash2 } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { TaskSelect } from '@/components/tasks/TaskSelect';
import { toast } from 'sonner';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import type { MCPServerConfig } from '@/lib/persistence/storage';
import { setMCPServerEnabled, removeMCPServer } from '@/lib/mcp/store';
import { verificationVersion } from '@/lib/mcp/catalog-storage';
import type { MCPConnectionStatus } from '@/hooks/useMCPCatalog';
import { webMcpOrigin } from '@/lib/mcp/browser-sources';
import { usesQwennoteSession } from '@/lib/mcp/qwennote-constants';
import { MCPSignOut } from './MCPSignOut';
import type { MCPCatalogEntry } from '@/lib/mcp/catalog';
import { showConfirm } from '@/lib/ui/dialog';
import { getDisplayLanguage, t } from '@/lib/i18n';

interface MCPServerCardProps {
  server: MCPServerConfig;
  snapshot?: MCPCatalogEntry;
  status?: MCPConnectionStatus;
  statusFailed?: boolean;
  matches?: MCPCatalogEntry['tools'];
  searching?: boolean;
  readNotice?: string;
  onEdit?: () => void;
  onVerified?: () => void;
}

const statusLabel = {
  connecting: 'settings.mcp.status.connecting',
  connected: 'settings.mcp.status.connected',
  reconnecting: 'settings.mcp.status.probing',
  needs_attention: 'settings.mcp.status.needsAttention',
  disconnected: 'settings.mcp.status.disconnected',
  incomplete: 'settings.mcp.status.incomplete',
} as const;

export function MCPServerCard({ server, snapshot, status, statusFailed, matches = snapshot?.tools, searching = false, readNotice, onEdit, onVerified }: MCPServerCardProps) {
  const headingId = useId();
  const verifiedAt = status?.lastValidatedAt ?? snapshot?.fetchedAt;
  const verified = verifiedAt === undefined ? undefined : new Date(verifiedAt);
  const state = !server.enabled && status?.state !== 'incomplete' ? 'disconnected' :
    status?.state ?? (status?.connected ? 'connected' : undefined);
  const stateText = state === 'connected' && snapshot?.tools.length === 0
    ? t('settings.mcp.status.connectedEmpty')
    : state ? t(statusLabel[state]) : t('settings.mcp.status.notRecorded');
  const [checking, setChecking] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [requestFailed, setRequestFailed] = useState(false);
  const errorText = requestFailed || (server.enabled && statusFailed)
    ? t('errors.qwennote.backgroundUnavailable')
    : server.enabled && status?.error ? t(`settings.mcp.verify.error.${status.error}`) : '';
  const [query, setQuery] = useState('');
  const [visibility, setVisibility] = useState('all');
  const visible = matches?.filter(tool => (visibility === 'all' || tool.modelVisible === (visibility === 'model')) &&
    [tool.name, tool.displayName, tool.description].some(text => text?.toLowerCase().includes(query.trim().toLowerCase())));
  const refreshLabel = t('settings.mcp.actions.refreshTools');
  const canRefresh = server.enabled && state !== 'incomplete';
  async function refresh() {
    if (checking || !canRefresh) return;
    setChecking(true);
    setRequestFailed(false);
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'mcp_verify_connection', serverId: server.id, version: verificationVersion(server),
      });
      if (!response) setRequestFailed(true);
    } catch {
      setRequestFailed(true);
    } finally {
      setChecking(false);
      onVerified?.();
    }
  }

  const handleToggle = async (enabled: boolean) => {
    if (toggling) return;
    setToggling(true);
    setRequestFailed(false);
    try {
      await setMCPServerEnabled(server.id, enabled);
    } catch {
      setRequestFailed(true);
    } finally {
      setToggling(false);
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
    <section aria-labelledby={headingId} className="@container rounded-[10px] border border-border bg-card px-3.5 py-2.5">
      <Accordion type="single" collapsible defaultValue={searching ? server.id : undefined} key={searching ? 'search' : 'browse'}>
        <AccordionItem value={server.id}>
          <div className="grid grid-cols-6 items-center gap-x-2 gap-y-1 @min-[36rem]:grid-cols-[minmax(0,1fr)_7.5rem_5.5rem_6rem_auto] @min-[36rem]:[&:lang(zh)]:grid-cols-[minmax(0,1fr)_7.5rem_3rem_3.5rem_auto] @min-[36rem]:[&:lang(zh)]:gap-x-1.5 [&>h3]:col-span-3 [&>h3]:min-w-0 @min-[36rem]:[&>h3]:col-span-1">
            <AccordionTrigger className="min-w-0 flex-row-reverse items-center justify-end gap-2 py-2 [&>svg]:-rotate-90 [&[data-state=open]>svg]:rotate-0">
              <span id={headingId} className="truncate" title={server.name}>{server.name}</span>
              <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${state === 'connected' ? 'bg-success' : 'bg-muted-foreground/45'}`} />
            </AccordionTrigger>
            <Badge variant="outline" className="col-span-2 col-start-1 row-start-2 max-w-full text-[10px] uppercase @min-[36rem]:col-span-1 @min-[36rem]:col-start-2 @min-[36rem]:row-start-1">{server.transport.type === 'streamable-http' ? 'Streamable-HTTP' : 'SSE'}</Badge>
            <span role="status" className="col-span-2 col-start-3 row-start-2 text-xs text-muted-foreground @min-[36rem]:col-span-1 @min-[36rem]:col-start-3 @min-[36rem]:row-start-1">{stateText}</span>
            <span className="col-span-2 col-start-5 row-start-2 text-xs tabular-nums text-muted-foreground @min-[36rem]:col-span-1 @min-[36rem]:col-start-4 @min-[36rem]:row-start-1">{snapshot ? t('settings.mcp.catalog.discovered', snapshot.tools.length) : (readNotice ?? t('settings.mcp.catalog.unknown'))}</span>
            <div className="col-span-3 col-start-4 row-start-1 flex items-center justify-self-end gap-1 @min-[36rem]:col-span-1 @min-[36rem]:col-start-5">
              <Switch checked={server.enabled} disabled={toggling || state === 'incomplete'} onCheckedChange={handleToggle}
                aria-label={t('settings.mcp.actions.toggle')} title={t(server.enabled ? 'settings.mcp.actions.disconnect' : 'settings.mcp.actions.reconnect')} />
              {canRefresh && (
                <Button variant="ghost" size="icon" className="size-7" disabled={checking} aria-label={refreshLabel} title={refreshLabel} onClick={() => void refresh()}>
                  <RefreshCw className={checking ? 'animate-spin motion-reduce:animate-none' : ''} />
                </Button>
              )}
              <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border" />
              <Button variant="ghost" size="icon" className="size-7" disabled={!onEdit} onClick={onEdit} aria-label={t('settings.mcp.actions.edit')}>
                <Pencil />
              </Button>
              <Button variant="ghost" size="icon" className="size-7" onClick={handleDelete} aria-label={t('settings.mcp.actions.delete')}>
                <Trash2 />
              </Button>
            </div>
          </div>
          {verified && (
            <time dateTime={verified.toISOString()} className="block text-xs text-muted-foreground">
              {t('settings.mcp.catalog.verifiedAt', [verified.toLocaleString(getDisplayLanguage() || undefined)])}
            </time>
          )}
          {server.enabled && state === 'reconnecting' && status?.nextRetryAt !== undefined && (
            <p className="text-xs text-muted-foreground">
              {t('settings.mcp.status.retryAt', [new Date(status.nextRetryAt).toLocaleString(getDisplayLanguage() || undefined)])}
            </p>
          )}
          <AccordionContent className="mt-1 border-t pt-3 pb-1">
          <div className="mb-2 flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{usesQwennoteSession(server) ? server.transport.url : webMcpOrigin(server.transport.url)}</span>
            {usesQwennoteSession(server) && <MCPSignOut server={server} />}
          </div>
          {snapshot ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {(snapshot.stale || state !== 'connected') && <Badge variant="secondary">{t('settings.mcp.catalog.historical')}</Badge>}
              <span>{t('settings.mcp.catalog.modelVisibleCount', [String(snapshot.tools.filter(tool => tool.modelVisible).length)])}</span>
            </div>
          ) : <p className="text-xs text-muted-foreground">{readNotice ?? t('settings.mcp.catalog.unknown')}</p>}
            {Boolean(matches?.length) && (
              <div className="my-3 flex flex-wrap items-center gap-2">
                <Input type="search" className="h-[34px] min-w-32 flex-1" aria-label={t('settings.mcp.catalog.search')} placeholder={t('settings.mcp.catalog.searchHint')} value={query} onChange={e => setQuery(e.target.value)} />
                <div className="w-[8.5em] max-w-full text-sm">
                  <TaskSelect aria-label={t('settings.mcp.verify.allTools')} value={visibility} onChange={e => setVisibility(e.target.value)}>
                    <option value="all">{t('settings.mcp.verify.allTools')}</option>
                    <option value="model">{t('settings.mcp.catalog.modelVisible')}</option>
                    <option value="app">{t('settings.mcp.catalog.appOnly')}</option>
                  </TaskSelect>
                </div>
              </div>
            )}
            {visible?.length ? (
              <ul className="flex flex-col gap-2">
                {visible.map(tool => (
                  <li key={tool.name} className="rounded-[8px] border border-border/60 bg-muted/40 p-2.5">
                    <div className="grid grid-cols-[minmax(0,1fr)_6rem] items-start gap-x-2 gap-y-1">
                      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                        {tool.displayName && <span className="break-words font-medium">{tool.displayName}</span>}
                        <span className="break-all font-mono text-xs">{tool.name}</span>
                      </div>
                      <span className="text-center text-xs leading-5 text-muted-foreground">{tool.modelVisible ? t('settings.mcp.catalog.modelVisible') : t('settings.mcp.catalog.appOnly')}</span>
                      {tool.description && <p className="col-span-2 whitespace-pre-wrap break-words text-xs text-muted-foreground">{tool.description}</p>}
                    </div>
                  </li>
                ))}
              </ul>
            ) : !readNotice && <p className="text-xs text-muted-foreground">{matches?.length ? t('settings.mcp.catalog.matches', 0) : snapshot ? t('settings.mcp.browserSources.noTools') : t('settings.mcp.catalog.unknownHint')}</p>}
          </AccordionContent>
        </AccordionItem>
      </Accordion>
      {errorText && <p role="alert" className="mt-2 break-words border-t pt-2 text-xs text-destructive">{errorText}</p>}
    </section>
  );
}
