import { useId, useMemo, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SettingsChipRadioGroup } from '@/components/settings/SettingsPrimitives';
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
      <details className="rounded-[10px] border border-border bg-card px-3.5 py-2.5 text-xs text-muted-foreground">
        <summary className="cursor-pointer font-medium text-foreground/80">
          {t('settings.mcp.catalog.search')} · {t('settings.mcp.catalog.sortBy')}
        </summary>
        <div className="mt-3 space-y-3 border-t border-border/70 pt-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-search`} className="text-xs font-medium text-foreground">{t('settings.mcp.catalog.search')}</Label>
            <Input id={`${id}-search`} type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder={t('settings.mcp.catalog.searchHint')} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span id={`${id}-order`} className="text-xs font-medium text-foreground">{t('settings.mcp.catalog.sortBy')}</span>
            <SettingsChipRadioGroup
              labelId={`${id}-order`}
              value={order}
              options={[
                { value: 'name', getLabel: () => t('settings.mcp.form.name') },
                { value: 'verified', getLabel: () => t('settings.mcp.catalog.lastVerified') },
              ]}
              onChange={value => setOrder(value === 'verified' ? 'verified' : 'name')}
            />
          </div>
        </div>
      </details>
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
