import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { PasswordInput } from '@/components/ui/password-input';
import { Label } from '@/components/ui/label';
import { TaskSelect } from '@/components/tasks/TaskSelect';
import { t } from '@/lib/i18n';
import type { McpDraft, McpDraftRow, McpDraftSelection } from '@/lib/mcp/setup';

const changedFieldLabels = {
  name: 'settings.mcp.form.name',
  url: 'settings.mcp.form.url',
  transport: 'settings.mcp.form.transport',
  auth: 'settings.mcp.form.authType',
  credentials: 'settings.mcp.setup.credentialReplacement',
  headers: 'settings.mcp.form.headers',
} as const satisfies Record<NonNullable<McpDraftRow['update']>['changes'][number], string>;

const issueLabels = {
  unrecognized: 'settings.mcp.setup.issues.unrecognized',
  ambiguous: 'settings.mcp.setup.issues.ambiguous',
  missing_url: 'settings.mcp.errors.urlRequired',
  invalid_url: 'settings.mcp.setup.issues.invalidUrl',
  missing_transport: 'settings.mcp.setup.issues.missingTransport',
  missing_credentials: 'settings.mcp.setup.credentialsMissing',
  invalid_headers: 'settings.mcp.setup.issues.invalidHeaders',
  auth_conflict: 'settings.mcp.errors.authHeaderConflict',
  unsupported_stdio: 'settings.mcp.setup.issues.unsupportedStdio',
  unsupported_transport: 'settings.mcp.setup.issues.unsupportedTransport',
  oauth_required: 'settings.mcp.setup.issues.oauth',
  unsupported_auth: 'settings.mcp.setup.issues.unsupportedAuth',
  unsafe_http: 'settings.mcp.setup.issues.unsafeHttp',
  target_changed: 'settings.mcp.setup.issues.targetChanged',
  stale: 'settings.mcp.setup.issues.stale',
} as const satisfies Record<McpDraftRow['issues'][number], string>;

const authLabels = {
  none: 'settings.mcp.setup.noAuth',
  bearer: 'settings.mcp.form.authBearer',
  headers: 'settings.mcp.form.headers',
  oauth: 'settings.mcp.setup.oauth',
} as const satisfies Record<McpDraftRow['auth'], string>;

interface Props {
  preview: McpDraft;
  busy: boolean;
  onBack: () => void;
  backLabel?: string;
  hideTitle?: boolean;
  onCancel: () => void;
  onSave: (selections: McpDraftSelection[]) => void;
  onProvideBearerToken?: (key: string, token: string) => void;
}

function MCPSetupPreview({ preview, busy, onBack, backLabel, hideTitle, onCancel, onSave, onProvideBearerToken }: Props) {
  const [tokenByKey, setTokenByKey] = useState<Record<string, string>>({});
  const [draftEdits, setDraftEdits] = useState<{ draftId: string; rows: Record<string, Omit<McpDraftSelection, 'key'>> }>();
  const edits = draftEdits?.draftId === preview.draftId ? draftEdits.rows : undefined;
  const rows = preview.rows.map(row => {
    const isUpdate = row.state === 'ready' && Boolean(row.update);
    const initialAction: McpDraftSelection['action'] = row.state === 'ready' && !row.update?.issues.length
      ? (isUpdate ? 'update' : 'add') : row.state === 'duplicate' ? undefined : 'skip';
    const selection: McpDraftSelection = { key: row.key, action: initialAction, ...edits?.[row.key] };
    return { row, isUpdate, initialAction, selection };
  });
  const selected = rows.filter(({ selection }) => selection.action !== 'skip');
  const invalid = selected.some(({ row, selection }) => row.state === 'conflict' && selection.action === 'add' &&
    (!selection.name?.trim() || selection.name.trim().toLowerCase() === row.name.toLowerCase()));

  function change(key: string, patch: Omit<McpDraftSelection, 'key'>) {
    setDraftEdits({ draftId: preview.draftId, rows: { ...edits, [key]: { ...edits?.[key], ...patch } } });
  }

  return (
    <div className="space-y-3">
      {!hideTitle && <h3 className="text-sm font-medium">{t('settings.mcp.setup.preview')}</h3>}
      <p className="text-xs text-muted-foreground">{t('settings.mcp.setup.saveHint')}</p>
      <ul className="space-y-2">
        {rows.map(({ row, isUpdate, initialAction, selection }, index) => {
          const name = row.name || t('settings.mcp.setup.unnamed', [String(index + 1)]);
          const reviewingUpdate = isUpdate || selection.action === 'update';
          const fields = reviewingUpdate && row.update ? row.update : row;
          const issues = [...row.issues, ...(row.update?.issues ?? [])];
          return (
            <li key={row.key} className="space-y-2 rounded-md border p-3">
              <div className="flex items-center gap-2">
                {row.state !== 'conflict' && (
                  <Checkbox aria-label={name} disabled={initialAction === 'skip' || busy} checked={selection.action !== 'skip'}
                    onCheckedChange={checked => change(row.key, { action: checked ? initialAction : 'skip' })} />
                )}
                <span className="min-w-0 flex-1 break-words text-sm font-medium">{name}</span>
                <span className="text-xs text-muted-foreground">{t(isUpdate ? 'settings.mcp.setup.update' : `settings.mcp.setup.row.${row.state}`)}</span>
              </div>
              {fields.url && <p className="break-all font-mono text-xs">{fields.url}</p>}
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                {fields.transport && <span>{row.inferredTransport ? t('settings.mcp.setup.inferredTransport', [fields.transport]) : fields.transport}</span>}
                <span>{t(authLabels[fields.auth])}</span>
                {fields.credentialsReady && fields.auth !== 'none' && <span>{t('settings.mcp.setup.credentialsReady')}</span>}
                {!!fields.headerNames.length && <span className="break-all">{t('settings.mcp.setup.headers', [fields.headerNames.join(', ')])}</span>}
              </div>
              {reviewingUpdate && !!row.update?.changes.length && (
                <p className="text-xs text-muted-foreground">
                  {t('settings.mcp.setup.changed', [row.update.changes.map(field => t(changedFieldLabels[field])).join(', ')])}
                </p>
              )}
              {issues.length > 0 && (
                <ul className="space-y-1 text-xs text-muted-foreground">
                  {[...new Set(issues)].map(issue => <li key={issue}>{t(issueLabels[issue])}</li>)}
                </ul>
              )}
              {row.state === 'incomplete' && row.auth === 'bearer' && row.issues.includes('missing_credentials') && onProvideBearerToken && (
                <div className="flex flex-wrap gap-2">
                  <div className="min-w-32 flex-1">
                    <PasswordInput aria-label={t('settings.mcp.form.bearerToken')} autoComplete="off"
                      value={tokenByKey[row.key] ?? ''} disabled={busy} onInput={event => {
                        const token = event.currentTarget.value;
                        setTokenByKey(current => ({ ...current, [row.key]: token }));
                      }} />
                  </div>
                  <Button size="sm" variant="outline" disabled={busy || !tokenByKey[row.key]?.trim()} onClick={() => {
                    onProvideBearerToken(row.key, tokenByKey[row.key].trim());
                    setTokenByKey(current => ({ ...current, [row.key]: '' }));
                  }}>{t('settings.mcp.setup.revise')}</Button>
                </div>
              )}
              {row.state === 'conflict' && (
                <div className="space-y-2">
                  <TaskSelect aria-label={t('settings.mcp.setup.conflictFor', [name])} disabled={busy}
                    value={selection.action} onChange={event => change(row.key, { action: event.target.value as McpDraftSelection['action'] })}>
                    <option value="skip">{t('settings.mcp.setup.skip')}</option>
                    {row.update && !row.update.issues.length && <option value="update">{t('settings.mcp.setup.update')}</option>}
                    <option value="add">{t('settings.mcp.setup.renameAdd')}</option>
                  </TaskSelect>
                  {selection.action === 'add' && (
                    <Label className="flex flex-col items-stretch gap-1 text-xs">
                      {t('settings.mcp.setup.newName')}
                      <Input disabled={busy} maxLength={256} value={selection.name ?? ''} onInput={event => change(row.key, { name: event.currentTarget.value })} />
                    </Label>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {!selected.length && <p className="text-xs text-muted-foreground">{t('settings.mcp.setup.noSelection')}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" size="sm" onClick={onBack} disabled={busy}>{backLabel ?? t('common.back')}</Button>
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>{t('common.cancel')}</Button>
        <Button size="sm" onClick={() => onSave(rows.map(({ selection }) => ({
          key: selection.key,
          ...(selection.action && { action: selection.action }),
          ...(selection.action === 'add' && selection.name?.trim() && { name: selection.name.trim() }),
        })))} disabled={busy || !selected.length || invalid}>{t('common.save')}</Button>
      </div>
    </div>
  );
}

export { MCPSetupPreview };
