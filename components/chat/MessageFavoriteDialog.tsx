import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { extractUserText, getAssistantText, getToolCalls } from '@/lib/agent/message-helpers';
import { t } from '@/lib/i18n';
import type { BroadcastMessage } from '@/lib/ipc/protocol';
import { listLibraryFavorites, removeLibraryFavorite, saveMessageFavorite, subscribeLibraryFavorites, type LibraryFavorite } from '@/lib/library/favorites';

function selectableMessageIds(messages: readonly BroadcastMessage[]): Set<string> {
  const ids = new Set<string>();
  const completedCalls = new Set(messages.flatMap(message =>
    message.role === 'toolResult' && message.entryId ? [(message as ToolResultMessage).toolCallId] : [],
  ));
  for (const message of messages) {
    if (!message.entryId) continue;
    if (message.role === 'user' || (message.role === 'assistant' &&
      getToolCalls(message as AssistantMessage).every(call => completedCalls.has(call.id)))) ids.add(message.entryId);
  }
  return ids;
}

function MessageFavoriteDialog({ sessionId, sessionTitle, messages, initialEntryId, eligible, onClose, onOpenLibrary }: {
  sessionId: string;
  sessionTitle?: string;
  messages: BroadcastMessage[];
  initialEntryId: string;
  eligible: ReadonlySet<string>;
  onClose: () => void;
  onOpenLibrary?: (favoriteId: string) => void;
}) {
  const [selected, setSelected] = useState(() => new Set([initialEntryId]));
  const [saving, setSaving] = useState(false);
  const [favorites, setFavorites] = useState<LibraryFavorite[]>([]);
  const initialChoice = useRef<HTMLLabelElement>(null);
  const selectedIds = [...eligible].filter(id => selected.has(id));
  const allSelected = selectedIds.length > 0 && selectedIds.length === eligible.size;
  const saved = favorites.find(favorite => favorite.kind === 'messages' && favorite.sessionId === sessionId
    && favorite.anchors.length === selectedIds.length && favorite.anchors.every(id => selected.has(id) && eligible.has(id)));

  useEffect(() => {
    let generation = 0;
    const refresh = async () => {
      const current = ++generation;
      try {
        const latest = await listLibraryFavorites();
        if (current === generation) setFavorites(latest);
      } catch (error) {
        console.warn('[chat] reading saved message favorites failed', error);
      }
    };
    const unsubscribe = subscribeLibraryFavorites(() => void refresh());
    void refresh();
    return () => { generation++; unsubscribe(); };
  }, []);

  useLayoutEffect(() => {
    initialChoice.current?.scrollIntoView({ block: 'nearest' });
  }, []);

  const save = async () => {
    if (saving || saved || selectedIds.length === 0) return;
    setSaving(true);
    try {
      const selectedAnchors = new Set(selectedIds);
      const calls = new Set<string>();
      const snapshot = messages.flatMap(({ entryId, ...message }) => {
        if (message.role === 'assistant') {
          // 工具回执与发起调用的选中消息一起保存，保持原有消息顺序。
          const included = !!entryId && selectedAnchors.has(entryId);
          for (const { id } of getToolCalls(message as AssistantMessage)) {
            if (included) calls.add(id);
            else calls.delete(id);
          }
        }
        if (message.role === 'toolResult' && calls.has((message as ToolResultMessage).toolCallId)) return [message];
        return entryId && selectedAnchors.has(entryId) ? [message] : [];
      });
      const favorite = await saveMessageFavorite({
        sessionId, title: sessionTitle || undefined, messages: snapshot, anchors: selectedIds,
      });
      onClose();
      toast.success(t('vfs.library.saved'), {
        action: onOpenLibrary ? { label: t('vfs.library.viewFavorite'), onClick: () => onOpenLibrary(favorite.id) } : undefined,
      });
    } catch (error) {
      console.warn('[chat] saving favorite failed', error);
      toast.error(t('vfs.library.actionFailed'));
      setSaving(false);
    }
  };

  const remove = async (favoriteId: string) => {
    if (saving) return;
    setSaving(true);
    try {
      await removeLibraryFavorite(favoriteId);
      setFavorites(current => current.filter(favorite => favorite.id !== favoriteId));
    } catch (error) {
      console.warn('[chat] removing favorite failed', error);
      toast.error(t('vfs.library.actionFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-w-lg max-h-[85dvh] grid-rows-[auto_minmax(0,1fr)_auto] p-4"
        showCloseButton={false} aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{t('chat.message.favoriteSelection')}</DialogTitle></DialogHeader>
        <div className="min-h-0 overflow-y-auto space-y-1">
          {messages.map(message => {
            const { entryId } = message;
            if (message.role !== 'user' && message.role !== 'assistant') return null;
            const disabled = !entryId || !eligible.has(entryId);
            const preview = message.role === 'user' ? extractUserText(message)?.trim()
              : getAssistantText(message as AssistantMessage).trim();
            return (
              <label className="flex items-start gap-2 rounded-md px-2 py-2 hover:bg-muted has-disabled:opacity-60"
                key={entryId ?? `${message.role}:${message.timestamp}`}
                ref={entryId === initialEntryId ? initialChoice : undefined}>
                <Checkbox className="mt-0.5" checked={!!entryId && !disabled && selected.has(entryId)} disabled={disabled || saving}
                  onCheckedChange={checked => {
                    if (!entryId) return;
                    setSelected(previous => {
                      const next = new Set(previous);
                      if (checked) next.add(entryId);
                      else next.delete(entryId);
                      return next;
                    });
                  }} />
                <div className="min-w-0">
                  <div className="text-xs font-medium">{t(message.role === 'user' ? 'chat.message.userLabel' : 'chat.message.assistantLabel')}</div>
                  {preview && <div className="line-clamp-3 break-words whitespace-pre-wrap text-sm">{preview}</div>}
                </div>
              </label>
            );
          })}
        </div>
        <DialogFooter className="flex flex-row flex-wrap items-center gap-2 sm:justify-start">
          <label className="inline-flex items-center gap-2 text-sm">
            <Checkbox checked={allSelected ? true : selectedIds.length > 0 ? 'indeterminate' : false}
              disabled={eligible.size === 0 || saving}
              onCheckedChange={checked => setSelected(checked ? new Set(eligible) : new Set())} />
            {t('common.selectAll')}
          </label>
          <span className="mr-auto text-xs text-muted-foreground" aria-live="polite">{t('common.selectedCount', selectedIds.length)}</span>
          <Button variant="outline" size="sm" disabled={saving} onClick={onClose}>{t('common.cancel')}</Button>
          {saved ? <>
            {onOpenLibrary && <Button variant="outline" size="sm" disabled={saving} onClick={() => {
              onClose();
              onOpenLibrary(saved.id);
            }}>{t('vfs.library.viewFavorite')}</Button>}
            <Button variant="outline" size="sm" disabled={saving} onClick={() => void remove(saved.id)}>
              {t('vfs.library.removeFavorite')}
            </Button>
          </> : <Button size="sm" disabled={saving || !selectedIds.length} onClick={() => void save()}>
            {t('vfs.library.favorite')}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export { MessageFavoriteDialog, selectableMessageIds };
