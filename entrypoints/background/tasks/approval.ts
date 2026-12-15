import { browser } from 'wxt/browser';
import { taskActivity } from '@/lib/agent/task-activity';
import { taskDb, activeTaskRunForSession } from '@/lib/persistence/task-db';
import type { TaskRun } from '@/lib/tasks/types';
import type { PermissionRequest } from '@/lib/agent/tool-permissions';
import { t } from '@/lib/i18n';
import { sessionManager } from '../chat/session-manager';
import { retainTaskRun } from './scheduler';

const prefix = 'cebian:task-approval:';
const approvalWindow = 10 * 60_000;
type Decision = 'once' | 'always' | 'denied';
type Control = Decision | 'stop' | 'expire' | 'recover';
type Permission = NonNullable<TaskRun['permission']>;

export async function cancelUnviewedChat(sessionId: string, hasViewer: (sessionId: string) => boolean) {
  if (!await activeTaskRunForSession(sessionId) && !hasViewer(sessionId)) await sessionManager.cancel(sessionId);
}

function resourceId(runId: string, permission: Permission) {
  return prefix + JSON.stringify([runId, permission.toolCallId, permission.requestId ?? null]);
}

function readId(id: string) {
  if (!id.startsWith(prefix)) return;
  try {
    const parts = JSON.parse(id.slice(prefix.length));
    if (Array.isArray(parts) && parts.length === 3 && typeof parts[0] === 'string' &&
        typeof parts[1] === 'string' && (parts[2] === null || typeof parts[2] === 'string')) {
      return { runId: parts[0] as string, toolCallId: parts[1] as string, requestId: parts[2] ?? undefined };
    }
  } catch {
    return;
  }
}

async function clearResource(id: string) {
  await Promise.allSettled([browser.alarms.clear(id), Promise.resolve().then(() => browser.notifications.clear(id))]);
}

function matches(permission: Permission | undefined, request: Pick<PermissionRequest, 'toolCallId' | 'requestId'>) {
  return permission?.toolCallId === request.toolCallId && permission.requestId === request.requestId;
}

async function permissionChanged(sessionId: string, request: PermissionRequest, pending: boolean) {
  const run = await taskDb.transaction('rw', taskDb.runs, async () => {
    const run = await activeTaskRunForSession(sessionId);
    if (!run) return;
    if (!pending) {
      if (run.permission && matches(run.permission, request)) {
        await taskDb.runs.update(run.id, { status: 'running', permission: undefined });
        return { clear: resourceId(run.id, run.permission) };
      }
      return;
    }
    if (sessionManager.pendingPermission(sessionId) !== request) return;
    const permission = { toolCallId: request.toolCallId, requestId: request.requestId,
      deadline: Date.now() + approvalWindow, title: request.title };
    await taskDb.runs.update(run.id, { status: 'waiting', permission });
    return { id: run.id, name: run.name, permission };
  });
  if (!run) return;
  if (run.clear !== undefined) return clearResource(run.clear);
  const id = resourceId(run.id, run.permission);
  await browser.alarms.create(id, { when: run.permission.deadline });
  try {
    await browser.notifications.create(id, {
      type: 'basic', iconUrl: browser.runtime.getURL('/icon/128.png'),
      title: t('chat.taskApproval.title'), message: run.name + ' · ' + request.title,
    });
  } catch (error) {
    console.warn('[task-approval] notification unavailable', error);
  }
  const current = await taskDb.runs.get(run.id);
  if (!matches(current?.permission, request) || current?.status !== 'waiting') await clearResource(id);
}

async function applyControl(runId: string, action: Control, requestId?: string, toolCallId?: string) {
  let release: (() => void) | undefined;
  const commitControl = () => taskDb.transaction('rw', taskDb.runs, async () => {
    const run = await taskDb.runs.get(runId);
    if (!run?.sessionId || (run.status !== 'waiting' && run.status !== 'running')) return;
    const permission = run.permission;
    let status: TaskRun['status'] = 'stopped';
    let result = t('chat.taskApproval.stopped');
    if (action !== 'stop') {
      if (run.status !== 'waiting' || !permission || permission.requestId !== requestId ||
          (toolCallId !== undefined && toolCallId !== permission.toolCallId)) return;
      const live = sessionManager.pendingPermission(run.sessionId);
      if (action === 'recover' && (!live || !matches(permission, live))) {
        status = 'interrupted';
        result = t('chat.taskApproval.interrupted');
      } else if (Date.now() >= permission.deadline) {
        status = 'timeout';
        result = t('chat.taskApproval.timeout');
      } else if (action === 'recover' || action === 'expire') {
        return { rearm: { id: resourceId(run.id, permission), when: permission.deadline } };
      } else {
        if (!live || !matches(permission, live) || (action === 'always' && live.allowAlways === false)) return;
        if (action !== 'denied') {
          await taskDb.runs.update(runId, { status: 'running', permission: undefined });
          return { run, decision: action };
        }
        status = 'failed';
        result = t('chat.taskApproval.denied');
      }
    }
    release = retainTaskRun(runId);
    await taskDb.runs.update(runId, {
      status, endedAt: Date.now(), result, unread: status !== 'stopped', permission: undefined,
    });
    return { run, cancel: true, decision: action === 'denied' && status === 'failed' ? 'denied' as const : undefined };
  });
  try {
    const effect = await commitControl();
    if (!effect) return;
    if (effect.rearm) {
      await browser.alarms.create(effect.rearm.id, { when: effect.rearm.when });
      return;
    }
    const { run, decision } = effect;
    try {
      if (decision && run.permission) {
        sessionManager.resolvePermission(run.sessionId!, run.permission.toolCallId, decision, run.permission.requestId);
      }
    } finally {
      try {
        if (effect.cancel) {
          taskActivity.current(run.sessionId!)?.end();
          await sessionManager.cancel(run.sessionId!);
        }
      } finally {
        if (run.permission) await clearResource(resourceId(run.id, run.permission));
      }
    }
  } finally {
    release?.();
  }
}

export function handleRunControl(action: 'stop' | 'deny' | 'approve', runId: string, requestId?: string): Promise<void> {
  return applyControl(runId, action === 'approve' ? 'once' : action === 'deny' ? 'denied' : 'stop', requestId);
}

export async function controlChatPermission(sessionId: string, toolCallId: string, decision: Decision, requestId?: string) {
  const run = await activeTaskRunForSession(sessionId);
  if (run) await applyControl(run.id, decision, requestId, toolCallId);
  else sessionManager.resolvePermission(sessionId, toolCallId, decision, requestId);
}

export function registerTaskApprovals() {
  sessionManager.onPermissionChange = permissionChanged;
  browser.alarms.onAlarm.addListener(alarm => {
    const key = readId(alarm.name);
    if (key) void applyControl(key.runId, 'expire', key.requestId, key.toolCallId).catch(console.error);
  });
  browser.notifications?.onClicked.addListener(id => {
    const key = readId(id);
    if (!key) return;
    void taskDb.runs.get(key.runId).then(run => {
      if (!run?.sessionId) return;
      const url = new URL(browser.runtime.getURL('/sidepanel.html'));
      url.searchParams.set('session', run.sessionId);
      url.searchParams.set('runId', run.id);
      return browser.tabs.create({ url: url.href });
    }).catch(console.error);
  });
  return taskDb.runs.where('status').equals('waiting').toArray().then(runs => Promise.all(runs.map(run =>
    applyControl(run.id, 'recover', run.permission?.requestId, run.permission?.toolCallId),
  ))).then(() => {});
}

export async function stopChat(sessionId: string) {
  const run = await activeTaskRunForSession(sessionId);
  if (run) await handleRunControl('stop', run.id);
  else await sessionManager.cancel(sessionId, { advanceQueue: true });
}
