import { useId, useMemo, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import type { MCPConnectionStatuses } from '@/hooks/useMCPCatalog';
import type { MCPCatalog } from '@/lib/mcp/catalog';
import { getDisplayLanguage, t } from '@/lib/i18n';
import type { MCPServerConfig } from '@/lib/persistence/storage';
import { catalogSources, type CatalogOrder } from './catalog-sources';
import { MCPServerCard } from './MCPServerCard';
import { MCPSetupForm } from './MCPSetupForm';

interface CatalogProps {
  servers: MCPServerConfig[];
  catalog: MCPCatalog;
  statuses?: MCPConnectionStatuses;
  statusFailed?: boolean;
  readNotice?: string;
  onVerified?: () => void;
}

function MCPServerCatalog({ servers, catalog, statuses, statusFailed, readNotice, onVerified }: CatalogProps) {
  const id = useId();
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState<CatalogOrder>('name');
  const [editingId, setEditingId] = useState<string>();
  const editing = servers.find(server => server.id === editingId);
  const language = getDisplayLanguage() || undefined;
  const sources = useMemo(() => catalogSources(servers, catalog, query, order, language), [servers, catalog, query, order, language]);
  const searching = Boolean(query.trim());
  const searchNotice = readNotice ?? (sources.some(source => source.snapshot === null) ? t('errors.mcpCatalogUnavailable') :
    sources.some(source => source.legacyProtected) ? t('settings.mcp.catalog.legacyProtected') : undefined);

  return (
    <div className="flex flex-col gap-3">
      <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">{t('settings.mcp.catalog.search')} · {t('settings.mcp.catalog.sortBy')}</summary><div className="mt-2 flex flex-col gap-2">
        <Label htmlFor={`${id}-search`}>{t('settings.mcp.catalog.search')}</Label>
        <Input id={`${id}-search`} type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder={t('settings.mcp.catalog.searchHint')} />
      </div>
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <span id={`${id}-order`} className="text-muted-foreground">{t('settings.mcp.catalog.sortBy')}</span>
        <RadioGroup aria-labelledby={`${id}-order`} orientation="horizontal" value={order}
          onValueChange={value => setOrder(value === 'verified' ? 'verified' : 'name')} className="flex flex-wrap gap-3">
          <Label><RadioGroupItem value="name" />{t('settings.mcp.form.name')}</Label>
          <Label><RadioGroupItem value="verified" />{t('settings.mcp.catalog.lastVerified')}</Label>
        </RadioGroup>
      </div></details>
      <div role="status" className="empty:hidden text-xs text-muted-foreground">
        {searching && (searchNotice ?? t('settings.mcp.catalog.matches', sources.reduce((n, source) => n + source.matches.length, 0)))}
      </div>
      {editing && <MCPSetupForm key={editing.id} server={editing} onSaved={onVerified} onDone={() => setEditingId(undefined)} />}
      {sources.filter(({ server }) => server.id !== editingId).map(({ server, snapshot, matches, legacyProtected }) =>
        <MCPServerCard key={`${server.id}:${server.updatedAt}:${server.enabled}:${server.catalogVersion ?? ''}`} server={server} status={Object.hasOwn(statuses ?? {}, server.id) ? statuses?.[server.id] : undefined} statusFailed={statusFailed} snapshot={snapshot ?? undefined} matches={matches} searching={searching} onVerified={onVerified}
          readNotice={readNotice ?? (snapshot === null ? t('errors.mcpCatalogUnavailable') : legacyProtected ? t('settings.mcp.catalog.legacyProtected') : undefined)}
          onEdit={editing ? undefined : () => setEditingId(server.id)} />)}
    </div>
  );
}

export { MCPServerCatalog };
