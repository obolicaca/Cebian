import { TaskSelect } from './TaskSelect';
import './task-editor.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ModelSelector } from '@/components/chat/ModelSelector';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useChatAppearance } from '@/hooks/useChatAppearance';
import { useStorageItem } from '@/hooks/useStorageItem';
import { getDisplayLanguage, t } from '@/lib/i18n';
import { customProviders, lastSelectedModel, providerCredentials } from '@/lib/persistence/storage';
import { magpieThinkingCatalog } from '@/lib/persistence/session-storage';
import { resolveModel } from '@/lib/providers/resolve-model';
import { getChatThinkingLevels, type ThinkingLevel } from '@/lib/providers/thinking-levels';
import { taskAction, type TaskContent, type TaskInput } from '@/lib/tasks/types';
import type { TaskDraft } from '@/lib/tools/draft-task';
import { chatAppearanceStyle } from '@/lib/ui/chat-appearance';
import { TaskComposer } from './TaskComposer';
import { TaskScheduleFields } from './TaskScheduleFields';
import { inspectSchedule, scheduleFields, webUrl } from './schedule-form';

function scheduleError(error: unknown) {
  switch (error instanceof Error && error.message) {
    case 'url':
      return t('chat.taskManager.invalidUrl');
    case 'zone':
      return t('chat.taskManager.invalidZone');
    case 'future':
      return t('chat.taskManager.future');
    case 'wallTime':
      return t('chat.taskManager.invalidTime');
    case 'weekdays':
      return t('chat.taskManager.chooseDays');
    case 'interval':
      return t('chat.taskManager.invalidInterval');
    default:
      return t('chat.taskManager.invalidRule');
  }
}

function SchedulePreview({ times, zone }: { times: number[]; zone: string }) {
  if (!times.length) return null;
  const locale = getDisplayLanguage() || undefined;
  const short = new Intl.DateTimeFormat(locale, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: zone,
  });
  const next = <>{t('chat.taskManager.next')} · <time dateTime={new Date(times[0]).toISOString()}>{short.format(times[0])}</time></>;
  if (times.length === 1) return <p className="task-editor-preview">{next}</p>;
  const full = new Intl.DateTimeFormat(locale, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    timeZone: zone, timeZoneName: 'shortOffset',
  });
  return (
    <details className="task-editor-preview">
      <summary>{next}</summary>
      <ol aria-label={t('chat.taskManager.preview')}>
        {times.map(time => <li key={time}><time dateTime={new Date(time).toISOString()}>{full.format(time)}</time></li>)}
      </ol>
    </details>
  );
}

interface Props {
  scheduleHint?: TaskDraft['scheduleHint'];
  draft: Partial<TaskInput>;
  id?: string;
  confirmationId?: string;
  requireTarget?: boolean;
  finishedOnce?: boolean;
  onCancel: () => void;
  onSaved: () => void;
}

function TaskForm({ draft, scheduleHint, id, confirmationId, requireTarget, finishedOnce, onCancel, onSaved }: Props) {
  const appearance = useChatAppearance();
  const [providers] = useStorageItem(providerCredentials, {});
  const [custom] = useStorageItem(customProviders, []);
  const [model, setModel] = useState(draft.model ?? null);
  const [thinkingCatalog] = useStorageItem(magpieThinkingCatalog, null);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | undefined>(draft.thinkingLevel);
  const supportedLevels = useMemo(() => {
    const resolved = model && resolveModel(model, providers, custom, thinkingCatalog);
    return resolved ? getChatThinkingLevels(resolved) : [];
  }, [model, providers, custom, thinkingCatalog]);
  const selectedLevel = thinkingLevel && supportedLevels.includes(thinkingLevel) ? thinkingLevel : undefined;
  useEffect(() => {
    if (draft.model) return;
    let mounted = true;
    lastSelectedModel
      .getValue()
      .then((value) => {
        if (mounted) setModel((chosen) => chosen ?? value);
      })
      .catch((e) => {
        if (mounted) setError(String(e));
      });
    return () => {
      mounted = false;
    };
  }, [draft.model]);
  const [name, setName] = useState(draft.name ?? '');
  const readDraft = useRef<() => Promise<TaskContent>>(null);
  const [initialContent] = useState<TaskContent>(() => ({
    instruction: draft.instruction ?? '',
    attachments: draft.attachments,
    slashPrompts: draft.slashPrompts,
    selectedSkills: draft.selectedSkills,
    composerDisplay: draft.composerDisplay,
  }));
  const [policy, setPolicy] = useState(draft.approvalPolicy ?? 'ask');
  const [target, setTarget] = useState(draft.targetUrl ?? '');
  const [fields, setFields] = useState(() => {
    const fields = scheduleFields(draft.schedule);
    if (draft.schedule) return fields;
    if (!scheduleHint) return { ...fields, kind: 'daily' as const };
    return { ...fields, kind: scheduleHint.kind, zone: scheduleHint.zone ?? fields.zone,
      match: scheduleHint.match ?? fields.match, url: draft.targetUrl ?? '' };
  });
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const [requestId] = useState(() => confirmationId ?? crypto.randomUUID());
  const [error, setError] = useState('');
  const original = !id && draft.schedule?.kind === 'interval' ? undefined : draft.schedule;
  const preview = useMemo(() => {
    try {
      return { times: inspectSchedule(fields, original, Date.now(), finishedOnce).next };
    } catch (e) {
      return { error: scheduleError(e) };
    }
  }, [fields, original, finishedOnce]);
  const invalidTarget = fields.kind !== 'url' && (target.trim() || requireTarget) && !webUrl(target);
  async function save() {
    if (inFlight.current) return;
    if (
      !name.trim() ||
      !readDraft.current ||
      !model
    ) {
      setError(t('chat.taskManager.required'));
      return;
    }
    if (invalidTarget) {
      setError(t('chat.taskManager.invalidUrl'));
      return;
    }
    let schedule;
    try {
      schedule = inspectSchedule(fields, original, Date.now(), finishedOnce).schedule;
    } catch (e) {
      setError(scheduleError(e));
      return;
    }
    inFlight.current = true;
    setSaving(true);
    try {
      const content = await readDraft.current();
      if (!readDraft.current) return;
      if (!(content.instruction.trim() || content.selectedSkills?.length || content.slashPrompts?.length)) {
        setError(t('chat.taskManager.required'));
        return;
      }
      await taskAction({
        action: 'save',
        id,
        confirmationId: id ? undefined : requestId,
        input: {
          ...content,
          sourceSessionId: draft.sourceSessionId,
          name: name.trim(),
          schedule,
          model,
          thinkingLevel: selectedLevel,
          approvalPolicy: policy,
          targetUrl: schedule.kind !== 'url' && target.trim() ? new URL(target.trim()).href : undefined,
        },
      });
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return (
    <>
      <div className="task-editor-body">
        <label>
          {t('chat.scheduledTasks.name')}
          <Input placeholder={t('chat.taskMaterials.nameExample')} autoFocus required value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <TaskScheduleFields fields={fields} onChange={setFields} />
        {preview.error && (fields.kind !== 'url' || fields.url.trim()) && (
          <p role="status" className="text-xs text-destructive">
            {preview.error}
          </p>
        )}
        {preview.times && <SchedulePreview times={preview.times} zone={fields.zone} />}
        <div className="task-editor-field" style={appearance ? chatAppearanceStyle(appearance) : undefined}>
          <span>{t('chat.scheduledTasks.instruction')}</span>
          <TaskComposer value={initialContent} readDraft={readDraft} model={model} />
        </div>
        {fields.kind !== 'url' && (
          <label>
            {t(requireTarget ? 'chat.taskManager.webpageRequired' : 'chat.taskManager.webpage')}
            <Input
              type="url"
              placeholder="https://example.com"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
            />
            {target && invalidTarget && (
              <span className="text-xs text-destructive">{t('chat.taskManager.invalidUrl')}</span>
            )}
          </label>
        )}
        <div className="task-editor-pair task-editor-model-settings">
          <div className="task-editor-field task-editor-model">
            <span>{t('chat.taskRecords.model')}</span>
            <ModelSelector
              activeModel={model}
              configuredProviders={providers}
              customProviders={custom}
              onSelect={(provider, modelId) => {
                const next = { provider, modelId };
                const resolved = resolveModel(next, providers, custom, thinkingCatalog);
                if (!resolved || (thinkingLevel && !getChatThinkingLevels(resolved).includes(thinkingLevel))) {
                  setThinkingLevel(undefined);
                }
                setModel(next);
              }}
            />
          </div>
          <label>
            {t('chat.taskManager.thinkingLevel')}
            <TaskSelect value={selectedLevel ?? ''} disabled={!supportedLevels.length}
              onChange={(event) => setThinkingLevel(supportedLevels.find(level => level === event.target.value))}>
              <option value="">{t('chat.taskManager.followChatThinking')}</option>
              {supportedLevels.map(level => <option key={level} value={level}>{t(`chat.thinking.levels.${level}`)}</option>)}
            </TaskSelect>
          </label>
          <label>
            {t('chat.taskManager.approval')}
            <TaskSelect

              value={policy}
              onChange={(e) => setPolicy(e.target.value as TaskInput['approvalPolicy'])}
            >
              {(['ask', 'assist', 'full'] as const).map((p) => (
                <option value={p} key={p}>
                  {t(`chat.approval.${p}`)}
                </option>
              ))}
            </TaskSelect>
          </label>
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
      <div className="task-editor-footer">
        <Button variant="outline" disabled={saving} onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button disabled={saving} onClick={save}>
          {t('chat.taskMaterials.save')}
        </Button>
      </div>
    </>
  );
}
export { TaskForm };
