import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { t } from '@/lib/i18n';
import type { BroadcastMessage } from '@/lib/ipc/protocol';
import { favoriteSelection, type FavoriteChoice } from '@/lib/library/message-selection';
import { ConversationMessages } from './ConversationMessages';
import { listLibraryFavorites, removeLibraryFavorite, saveMessageFavorite, subscribeLibraryFavorites, type LibraryFavorite } from '@/lib/library/favorites';

function MessageFavoriteDialog({ sessionId, sessionTitle, messages, initialEntryId, choices, onClose, onOpenLibrary }: {
  sessionId: string;
  sessionTitle?: string;
  messages: BroadcastMessage[];
  initialEntryId: string;
  choices: FavoriteChoice[];
  onClose: () => void;
  onOpenLibrary?: (favoriteId: string) => void;
}) {
  const [selected, setSelected] = useState(() => new Set(choices.filter(choice => choice.anchors.includes(initialEntryId)).map(choice => choice.id)));
  const [saving, setSaving] = useState(false);
  const [favorites, setFavorites] = useState<LibraryFavorite[]>([]);
  const initialChoice = useRef<HTMLDivElement>(null);
  const selectedChoices = choices.filter(choice => selected.has(choice.id));
  const selectedAnchors = new Set(selectedChoices.flatMap(choice => choice.anchors));
  const allSelected = selectedChoices.length > 0 && selectedChoices.length === choices.length;
  const saved = favorites.find(favorite => favorite.kind === 'messages' && favorite.sessionId === sessionId
    && favorite.anchors.length === selectedAnchors.size && favorite.anchors.every(id => selectedAnchors.has(id)));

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
    if (saving || saved || selectedChoices.length === 0) return;
    setSaving(true);
    try {
      const favorite = await saveMessageFavorite({
        sessionId, title: sessionTitle || undefined, ...favoriteSelection(messages, selectedChoices),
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
      <DialogContent className="sm:max-w-3xl max-h-[85dvh] grid-rows-[auto_minmax(0,1fr)_auto] p-4"
        showCloseButton={false} aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{t('chat.message.favoriteSelection')}</DialogTitle></DialogHeader>
        <div className="min-h-0 overflow-y-auto divide-y divide-border">
          {choices.map(choice => (
            <div key={choice.id} ref={choice.anchors.includes(initialEntryId) ? initialChoice : undefined}
              data-favorite-choice={choice.role} className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-3 px-1 py-3">
              <Checkbox className="mt-1" aria-label={t(choice.role === 'user' ? 'chat.message.userLabel' : 'chat.message.assistantLabel')}
                checked={selected.has(choice.id)} disabled={saving} onCheckedChange={checked => {
                  setSelected(previous => {
                    const next = new Set(previous);
                    if (checked) next.add(choice.id);
                    else next.delete(choice.id);
                    return next;
                  });
                }} />
              <div className="turn-navigation-transcript @container flex min-w-0 flex-col gap-4">
                <ConversationMessages messages={choice.messages} sessionId={sessionId} />
              </div>
            </div>
          ))}
        </div>
        <DialogFooter className="flex flex-row flex-wrap items-center gap-2 sm:justify-start">
          <label className="inline-flex items-center gap-2 text-sm">
            <Checkbox checked={allSelected ? true : selectedChoices.length > 0 ? 'indeterminate' : false}
              disabled={choices.length === 0 || saving}
              onCheckedChange={checked => setSelected(checked ? new Set(choices.map(choice => choice.id)) : new Set())} />
            {t('common.selectAll')}
          </label>
          <span className="mr-auto text-xs text-muted-foreground" aria-live="polite">{t('common.selectedCount', selectedChoices.length)}</span>
          <Button variant="outline" size="sm" disabled={saving} onClick={onClose}>{t('common.cancel')}</Button>
          {saved ? <>
            {onOpenLibrary && <Button variant="outline" size="sm" disabled={saving} onClick={() => {
              onClose();
              onOpenLibrary(saved.id);
            }}>{t('vfs.library.viewFavorite')}</Button>}
            <Button variant="outline" size="sm" disabled={saving} onClick={() => void remove(saved.id)}>
              {t('vfs.library.removeFavorite')}
            </Button>
          </> : <Button size="sm" disabled={saving || !selectedChoices.length} onClick={() => void save()}>
            {t('vfs.library.favorite')}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export { MessageFavoriteDialog };
