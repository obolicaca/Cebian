import { useState } from 'react';
import { ChevronDown, Clock3, Info, MessageCircleMore, Plus, Zap } from 'lucide-react';
import './task-page.css';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  OverflowMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { t } from '@/lib/i18n';
import type { TaskDraft } from '@/lib/tools/draft-task';
import type { TaskPage, TaskInput, TaskRun } from '@/lib/tasks/types';
import { MyTasks } from './MyTasks';
import { TaskForm } from './TaskForm';
import { TaskRecords } from './TaskRecords';
import { TaskTemplates } from './TaskTemplates';

interface Props {
  scheduleHint?: TaskDraft['scheduleHint'];
  onClose: () => void;
  onOpenSession: (run: TaskRun) => void;
  onCreateInChat: () => void;
  page: TaskPage;
  onPageChange: (page: TaskPage) => void;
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
  page,
  onPageChange,
  initialDraft,
  scheduleHint,
  confirmationId,
  onClose,
  onOpenSession,
  onCreateInChat,
}: Props) {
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
      data-page={page}
      className="automatic-tasks min-h-0 flex-1 overflow-y-auto bg-background text-foreground"
    >
      <div className="automatic-tasks-main">
        <div className="automatic-tasks-toolbar">
          <nav className="automatic-tasks-tabs" aria-label={t('chat.scheduledTasks.title')}>
            {(['mine', 'records', 'templates'] as const).map(tab => (
              <button type="button" key={tab} aria-pressed={page === tab} onClick={() => onPageChange(tab)}>
                {pages[tab]}
              </button>
            ))}
          </nav>
          <div className="automatic-tasks-actions">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button className="automatic-task-create" aria-label={t('chat.taskManager.create')} title={t('chat.taskManager.create')}>
                  <Plus /><span>{t('chat.taskManager.create')}</span><ChevronDown className="automatic-task-caret" />
                </Button>
              </DropdownMenuTrigger>
              <OverflowMenuContent align="end">
                <DropdownMenuItem onSelect={() => setEditor({ draft: {} })}>
                  <Clock3 />{t('chat.scheduledTasks.create')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setEditor({ draft: { schedule: { kind: 'url', url: '', match: 'exact' } } })}>
                  <Zap />{t('chat.taskManager.createUrl')}
                </DropdownMenuItem>
              </OverflowMenuContent>
            </DropdownMenu>
            <Button variant="outline" aria-label={t('chat.taskManager.createChat')} title={t('chat.taskManager.createChat')} onClick={onCreateInChat}>
              <MessageCircleMore /><span>{t('chat.taskManager.createChat')}</span>
            </Button>
          </div>
        </div>
        {page === 'mine' && (
          <>
            <p className="automatic-tasks-notice"><Info />{t('chat.taskManager.localScheduleNotice')}</p>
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
          <DialogContent aria-describedby={undefined} className="task-editor-dialog">
            <DialogHeader>
              <DialogTitle>
                {(editor.draft.schedule?.kind ?? (editor.confirmationId ? scheduleHint?.kind : undefined)) === 'url'
                  ? t(editor.id ? 'chat.taskMaterials.editUrl' : 'chat.taskManager.createUrl')
                  : t(editor.id ? 'chat.taskMaterials.editTimed' : 'chat.scheduledTasks.create')}
              </DialogTitle>
            </DialogHeader>
            <TaskForm
              {...editor}
              scheduleHint={editor.confirmationId ? scheduleHint : undefined}
              onCancel={closeEditor}
              onSaved={() => {
                setEditor(null);
                onPageChange('mine');
              }}
            />
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
export { OnceTasksPanel };
