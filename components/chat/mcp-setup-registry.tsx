import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { Textarea } from '@/components/ui/textarea';
import { t } from '@/lib/i18n';
import type { McpDraftRow, McpDraftSelection } from '@/lib/mcp/setup';
import type { McpSetupChatDetails, McpSetupChatRequest, McpSetupChatResponse } from '@/lib/tools/mcp-setup';
import { TOOL_MCP_SETUP } from '@/lib/tools/names';
import { uiToolRegistry, type InteractiveToolComponentProps } from '@/lib/tools/ui-registry';

function DraftPreview({ request, onResolve }: { request: McpSetupChatRequest; onResolve: (value: McpSetupChatResponse) => void }) {
  const rows = request.draft?.rows ?? [];
  const [selected, setSelected] = useState<Record<string, McpDraftSelection>>(() => Object.fromEntries(
    rows.filter(row => row.state === 'ready' || row.state === 'duplicate').map(row => [row.key, { key: row.key }]),
  ));
  const [source, setSource] = useState('');
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [showSource, setShowSource] = useState(!rows.some(row => row.state === 'ready' || row.state === 'duplicate' || row.state === 'conflict'));
  const [sent, setSent] = useState(false);

  function resolve(value: McpSetupChatResponse) {
    if (sent) return;
    setSent(true);
    onResolve(value);
  }

  function toggle(row: McpDraftRow, checked: boolean) {
    setSelected(current => {
      const next = { ...current };
      if (checked) next[row.key] = { key: row.key };
      else delete next[row.key];
      return next;
    });
  }

  const choices = Object.values(selected);
  const hasEmptyName = choices.some(selection => selection.action === 'add' && !selection.name?.trim());

  return (
    <section aria-label={t('chat.mcpSetup.title')} className="space-y-3 rounded-lg border border-border bg-card p-3 text-sm">
      <h3 className="font-medium">{t('chat.mcpSetup.title')}</h3>
      {request.origin && <p className="break-all text-xs text-muted-foreground">{t('chat.mcpSetup.origin', [request.origin])}</p>}
      {request.invalidInput && <p className="text-xs text-destructive" role="alert">{t('chat.mcpSetup.invalid')}</p>}
      {rows.map(row => {
        const choice = selected[row.key];
        return (
          <div key={row.key} className="space-y-1 rounded-md border border-border p-2">
            <div className="flex flex-wrap items-center gap-2">
              {(row.state === 'ready' || row.state === 'duplicate') && <input type="checkbox" checked={!!choice}
                aria-label={row.name} onChange={event => toggle(row, event.target.checked)} />}
              <span className="break-all font-medium">{row.name}</span>
              <span className="text-xs text-muted-foreground">{t(`chat.mcpSetup.state.${row.state}`)}</span>
            </div>
            {row.url && <p className="break-all text-xs text-muted-foreground">{row.url}</p>}
            <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
              {row.transport && <span>{row.transport}{row.inferredTransport ? ` · ${t('chat.mcpSetup.suggested')}` : ''}</span>}
              <span>{t(`chat.mcpSetup.auth.${row.auth}`)}</span>
              {row.headerNames.length > 0 && <span>{row.headerNames.join(', ')}</span>}
            </div>
            {row.state === 'conflict' && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <select aria-label={row.name} className="rounded border bg-background p-1" value={choice?.action ?? 'skip'}
                  onChange={event => {
                    const action = event.target.value;
                    if (action === 'skip') toggle(row, false);
                    else if (action === 'add' || action === 'update') setSelected(current => ({ ...current, [row.key]: { key: row.key, action } }));
                  }}>
                  <option value="skip">{t('chat.mcpSetup.skip')}</option>
                  {row.update && !row.update.issues.length && <option value="update">{t('chat.mcpSetup.update')}</option>}
                  <option value="add">{t('chat.mcpSetup.rename')}</option>
                </select>
                {choice?.action === 'add' && <Input aria-label={t('settings.mcp.form.name')} value={choice.name ?? ''}
                  onChange={event => setSelected(current => ({ ...current, [row.key]: { ...choice, name: event.target.value } }))} />}
              </div>
            )}
            {row.state === 'incomplete' && row.auth === 'bearer' && row.issues.includes('missing_credentials') && (
              <div className="flex gap-2">
                <PasswordInput aria-label={t('chat.mcpSetup.token')} autoComplete="off" value={tokens[row.key] ?? ''}
                  onChange={event => setTokens(current => ({ ...current, [row.key]: event.target.value }))} />
                <Button size="sm" variant="outline" disabled={sent || !tokens[row.key]?.trim()}
                  onClick={() => resolve({ kind: 'credential', requestId: request.requestId, key: row.key, bearerToken: tokens[row.key] })}>
                  {t('chat.mcpSetup.revise')}
                </Button>
              </div>
            )}
          </div>
        );
      })}
      {showSource ? (
        <div className="space-y-2">
          <Textarea aria-label={t('chat.mcpSetup.paste')} placeholder={t('chat.mcpSetup.paste')} value={source}
            autoComplete="off" spellCheck={false} onChange={event => setSource(event.target.value)} />
          <Button size="sm" variant="outline" disabled={sent || !source.trim()}
            onClick={() => resolve({ kind: 'preview', requestId: request.requestId, text: source })}>{t('chat.mcpSetup.preview')}</Button>
        </div>
      ) : <Button size="sm" variant="ghost" onClick={() => setShowSource(true)}>{t('chat.mcpSetup.paste')}</Button>}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={sent} onClick={() => resolve({ kind: 'cancel', requestId: request.requestId })}>{t('common.cancel')}</Button>
        <Button size="sm" disabled={sent || !choices.length || hasEmptyName}
          onClick={() => resolve({ kind: 'save', requestId: request.requestId, selections: choices })}>{t('common.save')}</Button>
      </div>
    </section>
  );
}

function McpSetupChatCard({ args, isPending, toolResult, onResolve }: InteractiveToolComponentProps<McpSetupChatRequest>) {
  if (isPending && args?.requestId && onResolve) return <DraftPreview key={args.requestId} request={args} onResolve={onResolve} />;
  const result = toolResult?.details as McpSetupChatDetails | undefined;
  if (!result?.rows?.length) return null;
  return (
    <section aria-label={t('chat.mcpSetup.title')} className="space-y-2 rounded-lg border border-border bg-card p-3 text-sm">
      {result.rows.map(row => (
        <div key={row.key} className="flex flex-wrap items-center justify-between gap-1">
          <span className="break-all font-medium">{row.name}</span>
          <span className="text-xs text-muted-foreground" role="status">
            {row.verification === 'connected' ? t('chat.mcpSetup.connected', [String(row.discovered ?? 0)])
              : row.verification ? t(`chat.mcpSetup.${row.verification}`) : t(`chat.mcpSetup.result.${row.status}`)}
          </span>
        </div>
      ))}
    </section>
  );
}

uiToolRegistry.register({ name: TOOL_MCP_SETUP, Component: McpSetupChatCard });
