import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { ModelSelector } from '@/components/chat/ModelSelector';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useStorageItem } from '@/hooks/useStorageItem';
import { t } from '@/lib/i18n';
import { onceTasks, customProviders, lastSelectedModel, providerCredentials, type ModelIdentity } from '@/lib/persistence/storage';
import { createOnceMessage } from '@/lib/tasks/once';

export function OnceTasksPanel({ onClose }: { onClose: () => void }) {
  const [page, setPage] = useState<'mine' | 'create' | 'records'>('mine');
  const [tasks] = useStorageItem(onceTasks, []);
  const [defaultModel] = useStorageItem(lastSelectedModel, null);
  const [providers] = useStorageItem(providerCredentials, {});
  const [custom] = useStorageItem(customProviders, []);
  const [model, setModel] = useState<ModelIdentity | null>(null);
  const [saving, setSaving] = useState(false);
  const selected = model;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !selected) return;
    const fields = new FormData(event.currentTarget);
    setSaving(true);
    try {
      const input = { name: fields.get('name'), instruction: fields.get('instruction'),
        when: new Date(String(fields.get('when'))).getTime(), model: selected };
      const result = await chrome.runtime.sendMessage({ kind: createOnceMessage, input });
      if (!result?.ok) throw new Error(result?.error || t('chat.scheduledTasks.invalid'));
      setPage('mine');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }
  const visible = tasks.filter(task => page !== 'records' || task.startedAt);
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[90dvh] overflow-auto">
      <DialogHeader><DialogTitle>{t(page === 'create' ? 'chat.scheduledTasks.create' : 'chat.scheduledTasks.title')}</DialogTitle></DialogHeader>
      {page === 'create' ? <form className="grid gap-4 text-sm" onSubmit={submit}>
        <label>{t('chat.scheduledTasks.name')}<Input name="name" required autoFocus /></label>
        <label>{t('chat.scheduledTasks.when')} · {Intl.DateTimeFormat().resolvedOptions().timeZone}<Input name="when" type="datetime-local" required /></label>
        <label>{t('chat.scheduledTasks.instruction')}<Textarea name="instruction" required /></label>
        <ModelSelector activeModel={selected} configuredProviders={providers} customProviders={custom}
          onSelect={(provider, modelId) => setModel({ provider, modelId })} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => setPage('mine')}>{t('common.cancel')}</Button>
          <Button disabled={saving || !selected}>{t('common.save')}</Button>
        </div>
      </form> : <>
        <div className="flex flex-wrap gap-2">
          <Button variant={page === 'mine' ? 'secondary' : 'ghost'} onClick={() => setPage('mine')}>{t('chat.scheduledTasks.mine')}</Button>
          <Button variant={page === 'records' ? 'secondary' : 'ghost'} onClick={() => setPage('records')}>{t('chat.scheduledTasks.records')}</Button>
          <Button onClick={() => { setModel(defaultModel); setPage('create'); }}>{t('chat.scheduledTasks.create')}</Button>
        </div>
        <ul className="divide-y">{visible.map(task => <li key={task.id} className="py-3 text-sm">
          <strong>{task.name}</strong>
          <p className="text-muted-foreground">{new Date(task.startedAt ?? task.when).toLocaleString()} · {task.model.modelId} · {t(`chat.scheduledTasks.${task.status}`)}</p>
          {page === 'records' && <p className="whitespace-pre-wrap break-words">{task.result}</p>}
        </li>)}</ul>
        {!visible.length && <p className="text-muted-foreground text-sm">{t('chat.scheduledTasks.empty')}</p>}
      </>}
    </DialogContent>
  </Dialog>;
}
