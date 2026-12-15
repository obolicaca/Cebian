import { toast } from 'sonner';
import { t } from '@/lib/i18n';
import { removeLibraryFavorite, restoreWebFavorite, saveWebFavorite, type WebFavorite } from '@/lib/library/favorites';

async function bookmarkPage(page: Pick<WebFavorite, 'url' | 'title' | 'sessionId'>, onOpenLibrary?: (id: string) => void) {
  try {
    const saved = await saveWebFavorite(page);
    toast.success(t('vfs.library.saved'), {
      action: onOpenLibrary ? { label: t('vfs.library.viewFavorite'), onClick: () => onOpenLibrary(saved.id) } : undefined,
    });
  } catch {
    toast.error(t('vfs.library.actionFailed'));
  }
}

async function unbookmarkPage(favorite: WebFavorite) {
  try {
    await removeLibraryFavorite(favorite.id);
    toast.success(t('vfs.library.removed'), {
      action: {
        label: t('vfs.library.undo'),
        onClick: () => void restoreWebFavorite(favorite).catch(() => toast.error(t('vfs.library.actionFailed'))),
      },
    });
  } catch {
    toast.error(t('vfs.library.actionFailed'));
  }
}

export { bookmarkPage, unbookmarkPage };
