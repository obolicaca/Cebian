import { useEffect, useId, useRef, useState } from 'react';
import { FileJson, Plus, Upload } from 'lucide-react';
import { BrowserFilePicker } from '@/components/common/BrowserFilePicker';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { verificationVersion } from '@/lib/mcp/catalog-storage';
import type { MCPServerConfig } from '@/lib/persistence/storage';
import { t } from '@/lib/i18n';
import { makeEmpty, formToInput, MCPFormBody, isComplete, configToValues } from './MCPServerForm';
import { MCPSetupPreview } from './MCPSetupPreview';
import type { McpDraft, McpDraftRevision, McpDraftSelection, McpDraftSource } from '@/lib/mcp/setup';
import { cancelSetup, previewSetup, reviseSetup, saveSetup } from './setup-channel';

interface Props {
  onSaved?: () => void;
  server?: MCPServerConfig;
  onDone?: () => void;
}

function MCPSetupForm({ onSaved, server, onDone }: Props) {
  const textId = useId();
  const [editingServer] = useState(server);
  const [mode, setMode] = useState<'json' | 'manual' | undefined>(editingServer ? 'manual' : undefined);
  const [manual, setManual] = useState(() => editingServer ? configToValues(editingServer) : makeEmpty());
  const [text, setText] = useState('');
  const [preview, setPreview] = useState<McpDraft>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [failures, setFailures] = useState<{ key: string; message: string }[]>([]);
  const mounted = useRef(false);
  const activeDraft = useRef<string | undefined>(undefined);
  const savingDraft = useRef<string | undefined>(undefined);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (activeDraft.current && activeDraft.current !== savingDraft.current) {
        void cancelSetup(activeDraft.current);
      }
      activeDraft.current = undefined;
    };
  }, []);

  function closePreview() {
    if (activeDraft.current) void cancelSetup(activeDraft.current);
    activeDraft.current = undefined;
    setPreview(undefined);
    setError('');
  }

  function close() {
    closePreview();
    setMode(undefined);
    setManual(makeEmpty());
    setText('');
    setFailures([]);
    onDone?.();
  }

  async function requestPreview(source: McpDraftSource) {
    setBusy(true);
    setError('');
    setNotice('');
    setFailures([]);
    try {
      const reply = await previewSetup(source);
      if (!reply?.ok) {
        setError(t('settings.mcp.errors.setupPreview'));
        return;
      }
      if (!mounted.current) {
        void cancelSetup(reply.value.draftId);
        return;
      }
      activeDraft.current = reply.value.draftId;
      const [row] = reply.value.rows;
      if ('input' in source && !source.serverId && reply.value.rows.length === 1 && (row.state === 'ready' || row.state === 'duplicate')) {
        // 手填完整配置已在表单中展示。只有冲突或缺项才需要单独确认。
        setPreview(reply.value);
        await save(reply.value, [{ key: row.key, ...(row.state === 'ready' && { action: 'add' }) }]);
      } else {
        setPreview(reply.value);
      }
    } catch {
      setError(t('settings.mcp.errors.setupPreview'));
    } finally {
      setBusy(false);
    }
  }

  async function revise(draftId: string, key: string, patch: McpDraftRevision) {
    setBusy(true);
    setError('');
    try {
      const reply = await reviseSetup(draftId, key, patch);
      if (!reply?.ok) throw new Error();
      if (!mounted.current || activeDraft.current !== draftId) {
        void cancelSetup(reply.value.draftId);
        return;
      }
      activeDraft.current = reply.value.draftId;
      setPreview(reply.value);
    } catch {
      setError(t('settings.mcp.errors.setupPreview'));
    } finally {
      setBusy(false);
    }
  }

  async function readFile(file: File) {
    setBusy(true);
    setError('');
    try {
      const contents = await file.text();
      if (!mounted.current) return;
      if (!contents.trim()) {
        setError(t('settings.mcp.errors.setupPreview'));
        return;
      }
      setText(contents);
      await requestPreview({ text: contents });
    } catch {
      setError(t('settings.mcp.errors.setupFile'));
    } finally {
      setBusy(false);
    }
  }

  async function save(draft: McpDraft, selections: McpDraftSelection[]) {
    if (savingDraft.current) return;
    savingDraft.current = draft.draftId;
    setBusy(true);
    setError('');
    try {
      const reply = await saveSetup(draft.draftId, selections);
      if (!mounted.current) return;
      if (!reply?.ok) {
        setError(t(reply?.error === 'draft_unavailable' ? 'settings.mcp.errors.setupExpired' : 'settings.mcp.errors.setupSave'));
        return;
      }
      activeDraft.current = undefined;
      const failedRows = reply.value.rows.filter(row => row.status === 'failed' || row.status === 'blocked' || row.status === 'stale');
      const saved = reply.value.rows.some(row => ['added', 'updated', 'reused', 'saved_incomplete'].includes(row.status));
      if (failedRows.length) {
        setPreview(undefined);
        setFailures(failedRows.map(({ key, status }) => {
          const intendedName = selections.find(selection => selection.key === key)?.name
            ?? draft.rows.find(row => row.key === key)?.name ?? t('settings.mcp.title');
          return { key, message: t(status === 'stale' ? 'settings.mcp.setup.saveStale' : 'settings.mcp.setup.saveFailed', [intendedName]) };
        }));
      } else {
        close();
      }
      if (saved) {
        setNotice(t('settings.mcp.setup.saved'));
        onSaved?.();
      }
    } catch {
      setError(t('settings.mcp.errors.setupSave'));
    } finally {
      savingDraft.current = undefined;
      setBusy(false);
    }
  }

  return (
    <div className="@container space-y-2">
      {!mode ? (
        <div className="grid gap-2 @min-[28rem]:grid-cols-2">
          <Button variant="outline" size="sm" className="rounded-[8px] bg-card" onClick={() => { setNotice(''); setMode('manual'); }}>
            <Plus className="size-3.5" />{t('settings.mcp.actions.add')}
          </Button>
          <Button variant="outline" size="sm" className="rounded-[8px] bg-card" onClick={() => { setNotice(''); setMode('json'); }}>
            <FileJson className="size-3.5" />{t('settings.mcp.setup.importJson')}
          </Button>
        </div>
      ) : (
        <div className="space-y-3 rounded-[10px] border border-border bg-card p-3.5" aria-busy={busy}>
          {editingServer && <h3 className="break-words text-sm font-medium">{t('settings.mcp.setup.editing', [editingServer.name])}</h3>}
          {preview ? (
            <MCPSetupPreview key={preview.draftId} preview={preview} busy={busy} onBack={closePreview} onCancel={close}
              onRevise={(key, patch) => void revise(preview.draftId, key, patch)}
              onSave={selections => void save(preview, selections)} />
          ) : mode === 'manual' ? (
            <MCPFormBody values={manual} onChange={patch => setManual(values => ({ ...values, ...patch }))}
              onSubmit={() => void requestPreview({
                input: formToInput(manual),
                ...(editingServer && { serverId: editingServer.id, version: verificationVersion(editingServer) }),
              })} onCancel={close} busy={busy}
              hint={editingServer ? undefined : t('settings.mcp.setup.manualHint')}
              submitLabel={t(editingServer ? 'settings.mcp.setup.preview' : 'common.save')} submitDisabled={!isComplete(manual)} />
          ) : (
            <>
              <Label htmlFor={textId}>{t('settings.mcp.setup.json')}</Label>
              <Textarea id={textId} value={text} onInput={event => setText(event.currentTarget.value)}
                className="max-h-64 min-h-28 font-mono text-sm" spellCheck={false} autoComplete="off" autoCapitalize="off" disabled={busy} />
              <div className="flex flex-wrap justify-end gap-2">
                <BrowserFilePicker kind="files" accept=".json,application/json" label={t('settings.mcp.setup.uploadJson')}
                  disabled={busy} onError={() => setError(t('settings.mcp.errors.setupFile'))}
                  onSelect={([file]) => { if (file) void readFile(file); }}>
                  {({ ready, picking, open }) => (
                    <Button variant="outline" size="sm" className="mr-auto" disabled={busy || !ready || picking} onClick={open}>
                      <Upload className="size-3.5" />{t('settings.mcp.setup.uploadJson')}
                    </Button>
                  )}
                </BrowserFilePicker>
                <Button variant="ghost" size="sm" disabled={busy} onClick={close}>{t('common.cancel')}</Button>
                <Button size="sm" disabled={busy || !text.trim()} onClick={() => void requestPreview({ text })}>{t('settings.mcp.setup.preview')}</Button>
              </div>
            </>
          )}
          {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
        </div>
      )}
      {failures.length > 0 && (
        <ul role="alert" className="space-y-1 text-xs text-destructive">
          {failures.map(({ key, message }) => <li key={key} className="break-words">{message}</li>)}
        </ul>
      )}
      {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
    </div>
  );
}

export { MCPSetupForm };
