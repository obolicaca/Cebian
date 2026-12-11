import { useMemo, useState } from 'react';
import { MCPSetupPreview } from '@/components/settings/mcp/MCPSetupPreview';
import { BrowserFilePicker } from '@/components/common/BrowserFilePicker';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { useMCPCatalog } from '@/hooks/useMCPCatalog';
import { t } from '@/lib/i18n';
import type { McpSetupChatDetails, McpSetupChatRequest, McpSetupChatResponse } from '@/lib/tools/mcp-setup';
import { TOOL_MCP_SETUP } from '@/lib/tools/names';
import { uiToolRegistry, type InteractiveToolComponentProps } from '@/lib/tools/ui-registry';

function DraftPreview({ request, onResolve }: { request: McpSetupChatRequest; onResolve: (value: McpSetupChatResponse) => void }) {
  const [source, setSource] = useState('');
  const [showSource, setShowSource] = useState(!request.draft);
  const [sent, setSent] = useState(false);
  const [fileError, setFileError] = useState(false);

  function resolve(value: McpSetupChatResponse) {
    if (sent) return;
    setSent(true);
    onResolve(value);
  }

  const cancel = () => resolve({ kind: 'cancel', requestId: request.requestId });
  const preview = request.draft;
  return (
    <section aria-label={t('chat.mcpSetup.title')} className="space-y-3 rounded-lg border border-border bg-card p-3 text-sm">
      <h3 className="font-medium">{t('chat.mcpSetup.title')}</h3>
      {request.origin && <p className="break-all text-xs text-muted-foreground">{t('chat.mcpSetup.origin', [request.origin])}</p>}
      {request.invalidInput && <p className="text-xs text-destructive" role="alert">{t('chat.mcpSetup.invalid')}</p>}
      {request.chooseLink && <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={sent}
          onClick={() => resolve({ kind: 'read_link', requestId: request.requestId })}>{t('chat.mcpSetup.readLink')}</Button>
        <Button size="sm" variant="outline" disabled={sent}
          onClick={() => resolve({ kind: 'use_endpoint', requestId: request.requestId })}>{t('chat.mcpSetup.useEndpoint')}</Button>
      </div>}
      {preview && !showSource ? (
        <MCPSetupPreview preview={preview} busy={sent} hideTitle backLabel={t('chat.mcpSetup.paste')}
          onBack={() => setShowSource(true)} onCancel={cancel}
          onSave={selections => resolve({ kind: 'save', requestId: request.requestId, selections })}
          onRevise={(key, patch) => resolve({ kind: 'revise', requestId: request.requestId, key, patch })} />
      ) : (
        <div className="space-y-2">
          <Textarea aria-label={t('chat.mcpSetup.paste')} placeholder={t('chat.mcpSetup.paste')} value={source}
            autoComplete="off" spellCheck={false} onChange={event => setSource(event.target.value)} />
          <div className="flex flex-wrap justify-end gap-2">
            <BrowserFilePicker kind="files" accept=".json,application/json" label={t('settings.mcp.setup.uploadJson')}
              disabled={sent} onError={() => setFileError(true)} onSelect={([file]) => {
                if (file) void file.text().then(text => resolve({ kind: 'preview', requestId: request.requestId, text }), () => setFileError(true));
              }}>
              {({ ready, picking, open }) => <Button size="sm" variant="outline" className="mr-auto"
                disabled={sent || !ready || picking} onClick={open}>{t('settings.mcp.setup.uploadJson')}</Button>}
            </BrowserFilePicker>
            {preview && <Button size="sm" variant="outline" disabled={sent} onClick={() => setShowSource(false)}>{t('common.back')}</Button>}
            <Button size="sm" variant="ghost" disabled={sent} onClick={cancel}>{t('common.cancel')}</Button>
            <Button size="sm" disabled={sent || !source.trim()}
              onClick={() => resolve({ kind: 'preview', requestId: request.requestId, text: source })}>{t('settings.mcp.setup.preview')}</Button>
          </div>
          {fileError && <p className="text-xs text-destructive" role="alert">{t('settings.mcp.errors.setupFile')}</p>}
        </div>
      )}
    </section>
  );
}

const liveLabels = {
  connecting: 'chat.mcpSetup.pending',
  disconnected: 'chat.mcpSetup.disconnected',
  incomplete: 'settings.mcp.status.incomplete',
  reconnecting: 'settings.mcp.status.probing',
  needs_attention: 'chat.mcpSetup.needsAttention',
} as const;

function McpSetupResult({ rows }: { rows: McpSetupChatDetails['rows'] }) {
  const sources = useMemo(() => rows.flatMap(row => row.serverId ? [{ id: row.serverId }] : []), [rows]);
  const { catalog, statuses } = useMCPCatalog(sources);
  return (
    <section aria-label={t('chat.mcpSetup.title')} className="space-y-2 rounded-lg border border-border bg-card p-3 text-sm">
      {rows.map(row => {
        const status = row.serverId ? statuses[row.serverId]?.state : undefined;
        const snapshot = row.serverId ? catalog[row.serverId] : undefined;
        const tools = snapshot && snapshot !== 'legacy_protected' ? snapshot.tools : undefined;
        const live = status === 'connected' ? t('chat.mcpSetup.connected', [String(tools?.length ?? row.discovered ?? 0)])
          : status ? t(liveLabels[status]) : undefined;
        const outcome = row.verification === 'connected' ? t('chat.mcpSetup.connected', [String(row.discovered ?? 0)])
          : row.verification ? t(`chat.mcpSetup.${row.verification}`) : t(`chat.mcpSetup.result.${row.status}`);
        return (
          <div key={row.key} className="flex flex-wrap items-center justify-between gap-1">
            <span className="break-all font-medium">{row.name}</span>
            <span className="text-xs text-muted-foreground" role="status">{live ?? outcome}</span>
            {live && row.status !== 'saved_incomplete' && <span className="text-xs text-muted-foreground">
              {t(`chat.mcpSetup.result.${row.status}`)}
            </span>}
            {status === 'connected' && tools && <span className="basis-full text-xs text-muted-foreground">
              {t('settings.mcp.catalog.modelVisibleCount', [String(tools.filter(tool => tool.modelVisible).length)])}
            </span>}
          </div>
        );
      })}
    </section>
  );
}

function McpSetupChatCard({ args, isPending, toolResult, onResolve }: InteractiveToolComponentProps<McpSetupChatRequest>) {
  if (isPending && args?.requestId && onResolve) return <DraftPreview key={args.requestId} request={args} onResolve={onResolve} />;
  const result = toolResult?.details as McpSetupChatDetails | undefined;
  return result?.rows?.length ? <McpSetupResult rows={result.rows} /> : null;
}

uiToolRegistry.register({ name: TOOL_MCP_SETUP, Component: McpSetupChatCard });
