import { useState } from 'react';
import { ArrowLeft, ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { t } from '@/lib/i18n';
import type { TaskDraft } from '@/lib/tools/draft-task';
import type { TaskInput } from '@/lib/tasks/types';
import { MyTasks } from './MyTasks';
import { TaskForm } from './TaskForm';
import { TaskRecords } from './TaskRecords';
import { TaskTemplates } from './TaskTemplates';

interface Props {
  scheduleHint?: TaskDraft['scheduleHint'];
  onClose: () => void;
  onOpenSession: (id: string) => void;
  onCreateInChat: () => void;
  initialPage?: 'mine' | 'records';
  initialDraft?: Partial<TaskInput>;
  confirmationId?: string;
}
interface Editor {
  draft: Partial<TaskInput>;
  id?: string;
  confirmationId?: string;
  requireTarget?: boolean;
  finishedOnce?: boolean;
}

function OnceTasksPanel({
  initialPage = 'mine',
  initialDraft,
  scheduleHint,
  confirmationId,
  onClose,
  onOpenSession,
  onCreateInChat,
}: Props) {
  const [page, setPage] = useState<'mine' | 'records' | 'templates'>(initialPage);
  const [editor, setEditor] = useState<Editor | null>(() =>
    initialDraft ? { draft: initialDraft, confirmationId } : null,
  );
  const pages = {
    mine: t('chat.scheduledTasks.mine'),
    records: t('chat.scheduledTasks.records'),
    templates: t('chat.taskManager.templates'),
  };
  function closeEditor() {
    if (editor?.confirmationId) onClose();
    else setEditor(null);
  }

  return (
    <section
      aria-label={t('chat.scheduledTasks.title')}
      className="absolute inset-0 z-20 flex flex-col bg-background text-foreground"
    >
      <header className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
        <Button
          autoFocus
          variant="ghost"
          size="icon-sm"
          aria-label={t('common.back')}
          title={t('common.back')}
          onClick={onClose}
        >
          <ArrowLeft />
        </Button>
        <h1 className="text-sm font-semibold">{t('chat.scheduledTasks.title')}</h1>
      </header>
      <div className="grid min-w-0 content-start gap-3 overflow-y-auto p-3">
        <nav className="flex flex-wrap gap-1">
          {(['mine', 'records', 'templates'] as const).map((tab) => (
            <Button
              key={tab}
              size="sm"
              variant={tab === page ? 'secondary' : 'ghost'}
              aria-pressed={page === tab}
              onClick={() => setPage(tab)}
            >
              {pages[tab]}
            </Button>
          ))}
        </nav>
        {page === 'mine' && (
          <>
            <div className="flex flex-wrap gap-2">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm">
                    {t('chat.taskManager.create')}
                    <ChevronDown />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem onSelect={() => setEditor({ draft: {} })}>
                    {t('chat.scheduledTasks.create')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => setEditor({ draft: { schedule: { kind: 'url', url: '', match: 'exact' } } })}
                  >
                    {t('chat.taskManager.createUrl')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button size="sm" variant="outline" onClick={onCreateInChat}>
                {t('chat.taskManager.createChat')}
              </Button>
            </div>
            <MyTasks
              onEdit={(task) =>
                setEditor({
                  id: task.id,
                  draft: task,
                  finishedOnce: task.schedule.kind === 'once' && !task.nextAt,
                })
              }
            />
          </>
        )}
        {page === 'templates' && (
          <TaskTemplates onSelect={(draft, requireTarget) => setEditor({ draft, requireTarget })} />
        )}
        {page === 'records' && <TaskRecords onOpenSession={onOpenSession} />}
      </div>
      {editor && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) closeEditor();
          }}
        >
          <DialogContent className="max-h-[90dvh] min-w-0 grid-cols-[minmax(0,1fr)] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{t(editor.id ? 'chat.taskManager.edit' : 'chat.taskManager.create')}</DialogTitle>
            </DialogHeader>
            <TaskForm
              {...editor}
              scheduleHint={editor.confirmationId ? scheduleHint : undefined}
              onCancel={closeEditor}
              onSaved={() => {
                setEditor(null);
                setPage('mine');
              }}
            />
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
export { OnceTasksPanel };
