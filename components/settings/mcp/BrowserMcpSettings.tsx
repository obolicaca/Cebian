import { useEffect, useState } from 'react';
import { Copy, RefreshCw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { MCPEmptyState } from './MCPSectionHeading';
import {
  SettingsCard,
  SettingsGroup,
  SettingsRow,
} from '@/components/settings/SettingsPrimitives';
import { Switch } from '@/components/ui/switch';
import { TaskSelect } from '@/components/tasks/TaskSelect';
import { t } from '@/lib/i18n';
import {
  defaultBrowserMcpConfig, isMcpExtensionId,
  type BrowserMcpConfig, type ExtensionMcpState, type WebMcpState,
} from '@/lib/mcp/browser-sources';
import type { MCPTool } from '@/lib/mcp/client';

function ToolList({ tools }: { tools: MCPTool[] | undefined }) {
  if (!tools) return null;
  if (!tools.length) return <p className="text-xs text-muted-foreground">{t('settings.mcp.browserSources.noTools')}</p>;
  return (
    <ul className="space-y-1 text-xs">
      {tools.map((tool, index) => (
        <li key={index} className="rounded bg-muted/40 px-2 py-1 break-words">
          <span className="font-mono">{tool.name}</span>
          {tool.description && <p className="text-muted-foreground">{tool.description}</p>}
        </li>
      ))}
    </ul>
  );
}

function ExtensionCard({ id, enabled, onChange, onRemove }: {
  id: string; enabled: boolean; onChange: (enabled: boolean) => Promise<void>; onRemove: () => Promise<void>;
}) {
  const [state, setState] = useState<ExtensionMcpState>();
  const [loading, setLoading] = useState(false);

  async function refresh(authorize = false) {
    setLoading(true);
    try { setState(await chrome.runtime.sendMessage({ type: 'mcp_extension_status', id, authorize })); }
    catch { setState({ status: 'error' }); }
    finally { setLoading(false); }
  }
  const status = enabled ? state?.status : 'disabled';

  return (
    <div className="space-y-2 rounded-[10px] border border-border bg-card p-3.5">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{state?.name || id}</p>
          {enabled ? (
            <p className="text-xs text-muted-foreground">{t(`settings.mcp.browserSources.${loading ? 'loading' : (status ?? 'notChecked')}`)}</p>
          ) : (
            <Badge variant="secondary" className="text-[10px]">{t('settings.mcp.status.disabled')}</Badge>
          )}
        </div>
        {enabled && status === 'approval' && (
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void refresh(true)}>{t('settings.mcp.browserSources.authorize')}</Button>
        )}
        {enabled && (
          <Button size="icon" variant="ghost" aria-label={t('settings.mcp.browserSources.refresh')} disabled={loading} onClick={() => void refresh()}>
            <RefreshCw className="size-4" />
          </Button>
        )}
        <Switch checked={enabled} aria-label={t('settings.mcp.browserSources.toggleSource')} disabled={loading} onCheckedChange={value => void onChange(value).catch(() => toast.error(t('settings.mcp.browserSources.error')))} />
        <Button size="icon" variant="ghost" aria-label={t('settings.mcp.browserSources.remove')} disabled={loading} onClick={() => void onRemove().catch(() => toast.error(t('settings.mcp.browserSources.error')))}>
          <Trash2 className="size-4" />
        </Button>
      </div>
      {state?.error && enabled && <p className="break-words text-xs text-destructive">{state.error}</p>}
      {enabled && <ToolList tools={state?.tools} />}
    </div>
  );
}

function ExtensionSources({ sources, setSources }: {
  sources: BrowserMcpConfig['extensions']; setSources: (sources: BrowserMcpConfig['extensions']) => Promise<void>;
}) {
  const [id, setId] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [error, setError] = useState('');
  const clientId = chrome.runtime.id;
  async function add(value: string) {
    if (!isMcpExtensionId(value) || value === clientId) {
      setError(t('settings.mcp.browserSources.invalidId'));
      return;
    }
    if (Object.hasOwn(sources, value)) {
      setError(t('settings.mcp.browserSources.duplicateId'));
      return;
    }
    await setSources({ ...sources, [value]: true });
    setId('');
    setFormOpen(false);
  }
  return (
    <SettingsGroup
      title={t('settings.mcp.browserSources.extensions')}
      description={t('settings.mcp.browserSources.extensionsHint')}
      action={!formOpen && <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setFormOpen(true)}>{t('settings.mcp.browserSources.add')}</Button>}
    >
      <div className="space-y-2.5">
        <SettingsCard divided={false}>
          <div className="flex items-center gap-2 px-3.5 py-2.5 text-xs text-muted-foreground">
            <span className="shrink-0 font-medium text-foreground/80">{t('settings.mcp.browserSources.thisExtension')}</span>
            <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={clientId}>{clientId}</code>
            <Button size="icon-xs" variant="ghost" aria-label={t('settings.mcp.browserSources.copyId')} onClick={() => void navigator.clipboard.writeText(clientId).then(() => toast.success(t('settings.mcp.browserSources.copied')), () => toast.error(t('settings.mcp.browserSources.error')))}>
              <Copy className="size-3.5" />
            </Button>
          </div>
        </SettingsCard>
        {formOpen && (
          <form className="space-y-3 rounded-[10px] border border-border bg-card p-3.5" onSubmit={event => { event.preventDefault(); void add(id.trim()).catch(() => setError(t('settings.mcp.browserSources.error'))); }}>
            <div className="space-y-1.5">
              <Label htmlFor="mcp-provider-extension-id" className="text-xs font-medium">{t('settings.mcp.browserSources.extensionId')}</Label>
              <Input id="mcp-provider-extension-id" className="h-8 text-sm font-mono" autoFocus value={id} onChange={event => { setId(event.target.value); setError(''); }} />
              {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={() => { setFormOpen(false); setError(''); }}>{t('common.cancel')}</Button>
              <Button type="submit" size="sm">{t('settings.mcp.browserSources.add')}</Button>
            </div>
          </form>
        )}
        {!Object.keys(sources).length && <MCPEmptyState title={t('settings.mcp.browserSources.emptyExtensions')} />}
        {Object.entries(sources).map(([id, enabled]) => (
          <ExtensionCard key={`${id}:${enabled}`} id={id} enabled={enabled} onChange={value => setSources({ ...sources, [id]: value })} onRemove={() => {
            const next = { ...sources };
            delete next[id];
            return setSources(next);
          }} />
        ))}
      </div>
    </SettingsGroup>
  );
}

type WebTab = { id: number; origin: string; title: string; active: boolean };

function WebMcp({ config, setConfig }: {
  config: BrowserMcpConfig['web']; setConfig: (config: BrowserMcpConfig['web']) => Promise<void>;
}) {
  const [tabs, setTabs] = useState<WebTab[]>([]);
  const [tabId, setTabId] = useState<number | null>();
  const [state, setState] = useState<WebMcpState>();
  const [loading, setLoading] = useState(false);

  async function refresh() {
    setLoading(true);
    setState(undefined);
    try {
      const pages: WebTab[] = await chrome.runtime.sendMessage({ type: 'mcp_web_tabs' });
      if (!Array.isArray(pages)) throw new Error('Tab list unavailable');
      setTabs(pages);
      const selected = tabId === undefined ? (pages.find(page => page.active) ?? pages[0]) : pages.find(page => page.id === tabId);
      // A vanished selection is not permission to inspect a different page.
      setTabId(selected?.id ?? null);
      setState(selected ? await chrome.runtime.sendMessage({ type: 'mcp_web_status', tabId: selected.id }) : { status: 'noPage' });
    } catch { setState({ status: 'error' }); }
    finally { setLoading(false); }
  }

  const update = (value: typeof config) => void setConfig(value).then(() => setState(undefined), () => toast.error(t('settings.mcp.browserSources.error')));
  const origin = state?.origin;

  return (
    <section aria-label="WebMCP">
      <SettingsCard>
        <SettingsRow
          htmlFor="webmcp-enabled"
          title="WebMCP"
          description={t('settings.mcp.browserSources.webHint')}
          control={<Switch id="webmcp-enabled" checked={config.enabled} disabled={loading} aria-label="WebMCP" onCheckedChange={enabled => update({ ...config, enabled })} />}
        />
        {config.enabled && (
          <div className="space-y-2.5 p-3.5">
            <div className="flex items-center gap-2">
              <TaskSelect wrapperClassName="min-w-0 flex-1" disabled={loading || !tabs.length} aria-label={t('settings.mcp.browserSources.choosePage')} value={tabId ?? ''} onChange={event => { setTabId(Number(event.target.value)); setState(undefined); }}>
                {tabId == null && <option value="" disabled>{t('settings.mcp.browserSources.choosePage')}</option>}
                {tabs.map(tab => <option key={tab.id} value={tab.id}>{tab.title} · {tab.origin}</option>)}
              </TaskSelect>
              <Button variant="ghost" size="icon" disabled={loading} aria-label={t('settings.mcp.browserSources.refresh')} onClick={() => void refresh()}><RefreshCw className="size-4" /></Button>
            </div>
            {origin && state.status === 'approval' && (
              <Button size="sm" variant="outline" onClick={() => update({ ...config, origins: [...new Set([...config.origins, origin])] })}>
                {t('settings.mcp.browserSources.allowSite', [origin])}
              </Button>
            )}
            <p role="status" className="break-words text-xs text-muted-foreground">{t(`settings.mcp.browserSources.${loading ? 'loading' : (state?.status ?? 'notChecked')}`)}</p>
            {state?.error && <p className="break-words text-xs text-destructive">{state.error}</p>}
            <ToolList tools={state?.tools} />
          </div>
        )}
        {config.origins.length > 0 && (
          <div className="space-y-1.5 p-3.5">
            {config.origins.map(origin => (
              <div key={origin} className="flex items-center gap-2 rounded-[6px] border border-border px-2.5 py-1.5 text-xs">
                <span className="min-w-0 flex-1 break-words font-mono">{origin}</span>
                <Button variant="ghost" size="sm" disabled={loading} onClick={() => update({ ...config, origins: config.origins.filter(value => value !== origin) })}>{t('settings.mcp.browserSources.revoke')}</Button>
              </div>
            ))}
          </div>
        )}
      </SettingsCard>
    </section>
  );
}

export function BrowserMcpSettings() {
  const [config, setConfig] = useState(defaultBrowserMcpConfig);
  async function load(patch: Partial<BrowserMcpConfig> = {}) {
    const result = await chrome.runtime.sendMessage({ type: 'mcp_browser_config', ...patch });
    if (!result) throw new Error('Browser MCP settings unavailable');
    setConfig(result);
  }
  useEffect(() => {
    void load().catch(() => toast.error(t('settings.mcp.browserSources.error')));
  }, []);

  return (
    <>
      <ExtensionSources sources={config.extensions} setSources={extensions => load({ extensions })} />
      <WebMcp config={config.web} setConfig={web => load({ web })} />
    </>
  );
}
