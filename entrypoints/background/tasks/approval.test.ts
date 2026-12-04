import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { taskDb } from '@/lib/persistence/task-db';
import type { TaskRun } from '@/lib/tasks/types';
import type { PermissionRequest } from '@/lib/agent/tool-permissions';
import { cancelUnviewedChat, controlChatPermission, handleRunControl, registerTaskApprovals, stopChat } from './approval';
import { TaskScheduler } from './scheduler';

const { api, manager } = vi.hoisted(() => ({
  api: {
    alarms: { create: vi.fn(), clear: vi.fn(), onAlarm: { addListener: vi.fn() } },
    notifications: { create: vi.fn(), clear: vi.fn(), onClicked: { addListener: vi.fn() } },
    runtime: { getURL: (path: string) => 'chrome-extension://test' + path },
    tabs: { create: vi.fn() },
  },
  manager: {
    pendingPermission: vi.fn<() => PermissionRequest | undefined>(),
    resolvePermission: vi.fn(), cancel: vi.fn(),
    onPermissionChange: undefined as undefined | ((id: string, req: PermissionRequest, pending: boolean) => Promise<void>),
  },
}));
vi.mock('wxt/browser', () => ({ browser: api }));
vi.mock('../chat/session-manager', () => ({ sessionManager: manager }));
vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));

const run: TaskRun = { id: 'run', sessionId: 'session', taskId: 'task', status: 'running', trigger: 'manual',
  startedAt: 1, name: 'Example', model: { provider: 'test', modelId: 'm' }, approvalPolicy: 'ask' };
const request = { toolCallId: 'tool', requestId: 'id', title: 'Read tab', toolName: 'read', permissions: [] };
const start = Date.UTC(2026, 11, 4);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  vi.clearAllMocks();
  await taskDb.runs.put(run);
  manager.pendingPermission.mockReturnValue(request);
  await registerTaskApprovals();
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(taskDb.tables.map(table => table.clear()));
});
async function waitForApproval() {
  await manager.onPermissionChange!('session', request, true);
  return api.alarms.create.mock.calls[0][0] as string;
}

it('saves a deadline and opens the exact session from the notification', async () => {
  const id = await waitForApproval();
  expect(await taskDb.runs.get(run.id)).toMatchObject({ status: 'waiting', permission: {
    requestId: 'id', deadline: start + 600_000,
  } });
  expect(api.notifications.create).toHaveBeenCalledWith(id, expect.objectContaining({ message: 'Example · Read tab' }));
  api.notifications.onClicked.addListener.mock.calls[0][0](id);
  await vi.waitFor(() => expect(api.tabs.create).toHaveBeenCalledWith({
    url: 'chrome-extension://test/sidepanel.html?session=session&runId=run',
  }));
});

it('continues the same run once, even if notifications fail or a decision is delivered twice', async () => {
  api.notifications.create.mockRejectedValueOnce(new Error('disabled'));
  await waitForApproval();
  await handleRunControl('approve', run.id, 'stale');
  expect(manager.resolvePermission).not.toHaveBeenCalled();
  await Promise.all([handleRunControl('approve', run.id, 'id'), handleRunControl('approve', run.id, 'id')]);
  expect(manager.resolvePermission).toHaveBeenCalledExactlyOnceWith('session', 'tool', 'once', 'id');
  expect((await taskDb.runs.get(run.id))?.status).toBe('running');
});

it.each(['deny', 'stop'] as const)('persists %s before cancel and preserves terminal state on redelivery', async action => {
  await waitForApproval();
  const status = action === 'deny' ? 'failed' : 'stopped';
  manager.cancel.mockImplementationOnce(async () => {
    expect((await taskDb.runs.get(run.id))?.status).toBe(status);
  });
  if (action === 'deny') await controlChatPermission('session', 'tool', 'denied', 'id');
  else await handleRunControl('stop', run.id);
  await manager.onPermissionChange!('session', request, false);
  await handleRunControl('stop', run.id);
  expect(manager.cancel).toHaveBeenCalledTimes(1);
  expect((await taskDb.runs.get(run.id))?.status).toBe(status);
  if (action === 'deny') expect(manager.resolvePermission).toHaveBeenCalledWith('session', 'tool', 'denied', 'id');
});

it.each(['alarm', 'late click', 'recovery'])('expires the persisted deadline on %s', async source => {
  const id = await waitForApproval();
  vi.setSystemTime(start + 600_000);
  if (source === 'late click') await handleRunControl('approve', run.id, 'id');
  else if (source === 'recovery') await registerTaskApprovals();
  else api.alarms.onAlarm.addListener.mock.calls[0][0]({ name: id });
  await vi.waitFor(() => expect(manager.cancel).toHaveBeenCalledWith('session'));
  expect(manager.resolvePermission).not.toHaveBeenCalled();
  const expired = await taskDb.runs.get(run.id);
  expect(expired).toMatchObject({ status: 'timeout', unread: true });
  expect(expired?.endedAt).toBeGreaterThanOrEqual(start + 600_000);
});

it('marks a lost live approval interrupted on restart and ignores its old card', async () => {
  await waitForApproval();
  manager.pendingPermission.mockReturnValue(undefined);
  vi.setSystemTime(start + 700_000);
  await registerTaskApprovals();
  await handleRunControl('approve', run.id, 'id');
  expect((await taskDb.runs.get(run.id))?.status).toBe('interrupted');
  expect(manager.resolvePermission).not.toHaveBeenCalled();
});

it('keeps ordinary chat permission decisions on the existing bridge', async () => {
  await controlChatPermission('chat', 'tool', 'always', 'other');
  expect(manager.resolvePermission).toHaveBeenCalledWith('chat', 'tool', 'always', 'other');
});

it('keeps the task alive after the last viewer leaves and still grace-cancels an ordinary chat', async () => {
  await cancelUnviewedChat('session', () => false);
  await cancelUnviewedChat('reopened', () => true);
  await cancelUnviewedChat('ordinary', () => false);
  expect(manager.cancel).toHaveBeenCalledExactlyOnceWith('ordinary');
});

it.each(['running', 'waiting'] as const)('routes chat stop to the %s run', async status => {
  if (status === 'waiting') await waitForApproval();
  await cancelUnviewedChat('session', () => false);
  expect(manager.cancel).not.toHaveBeenCalled();
  await stopChat('session');
  expect(manager.cancel).toHaveBeenCalledExactlyOnceWith('session');
  expect((await taskDb.runs.get(run.id))?.status).toBe('stopped');
});

it.each(['success', 'failed', 'stopped', 'timeout', 'interrupted', 'skipped'] as const)(
  'uses ordinary chat controls after %s without changing the execution record', async status => {
    const finished = { ...run, status, endedAt: start, result: 'Original outcome' };
    await taskDb.runs.put(finished);
    await manager.onPermissionChange!('session', request, true);
    expect(api.notifications.create).not.toHaveBeenCalled();
    await controlChatPermission('session', 'tool', 'once', 'id');
    expect(manager.resolvePermission).toHaveBeenCalledExactlyOnceWith('session', 'tool', 'once', 'id');
    await stopChat('session');
    expect(manager.cancel).toHaveBeenCalledExactlyOnceWith('session', { advanceQueue: true });
    manager.cancel.mockClear();
    await cancelUnviewedChat('session', () => true);
    expect(manager.cancel).not.toHaveBeenCalled();
    await cancelUnviewedChat('session', () => false);
    expect(manager.cancel).toHaveBeenCalledExactlyOnceWith('session');
    expect(await taskDb.runs.get(run.id)).toEqual(finished);
  },
);

it('ignores a stale alarm after a second approval starts on the same tool call', async () => {
  const oldAlarm = await waitForApproval();
  await handleRunControl('approve', run.id, 'id');
  const second = { ...request, requestId: 'second' };
  vi.setSystemTime(start + 300_000);
  manager.pendingPermission.mockReturnValue(second);
  await manager.onPermissionChange!('session', second, true);
  vi.setSystemTime(start + 600_000);
  api.alarms.onAlarm.addListener.mock.calls[0][0]({ name: oldAlarm });
  await handleRunControl('approve', run.id, 'id');
  expect(await taskDb.runs.get(run.id)).toMatchObject({ status: 'waiting', permission: { requestId: 'second' } });
  expect(manager.cancel).not.toHaveBeenCalled();
});

it('rearms a live approval on recovery using its original deadline', async () => {
  const id = await waitForApproval();
  vi.setSystemTime(start + 200_000);
  await registerTaskApprovals();
  expect(api.alarms.create).toHaveBeenLastCalledWith(id, { when: start + 600_000 });
  expect((await taskDb.runs.get(run.id))?.status).toBe('waiting');
  expect(manager.cancel).not.toHaveBeenCalled();
});

it('clears the alarm and notification when the permission bridge dismisses the request', async () => {
  const id = await waitForApproval();
  manager.pendingPermission.mockReturnValue(undefined);
  await manager.onPermissionChange!('session', request, false);
  expect((await taskDb.runs.get(run.id))?.permission).toBeUndefined();
  expect(api.alarms.clear).toHaveBeenCalledWith(id);
  expect(api.notifications.clear).toHaveBeenCalledWith(id);
});

it.each([
  ['stop', 'stopped'], ['deny', 'failed'], ['timeout', 'timeout'],
] as const)('keeps the task occupied through %s and the original run cleanup', async (action, status) => {
  const original = Promise.withResolvers<string>();
  const cancel = Promise.withResolvers<void>();
  const execute = vi.fn(async () => 'next').mockImplementationOnce(() => original.promise);
  const scheduler = new TaskScheduler(execute, async () => {});
  const taskId = await scheduler.save({
    name: run.name, model: run.model, approvalPolicy: 'ask', instruction: 'Read the page',
    schedule: { kind: 'interval', anchor: start, minutes: 1, zone: 'UTC' },
  });
  const runId = await scheduler.manual(taskId);
  const sessionId = (await taskDb.runs.get(runId))!.sessionId!;
  await manager.onPermissionChange!(sessionId, request, true);
  await handleRunControl('approve', runId, 'id');
  const nextRequest = { ...request, requestId: 'second' };
  manager.pendingPermission.mockReturnValue(nextRequest);
  await manager.onPermissionChange!(sessionId, nextRequest, true);
  manager.cancel.mockImplementationOnce(() => cancel.promise);
  vi.setSystemTime(start + (action === 'timeout' ? 600_000 : 60_000));
  const control = handleRunControl(action === 'timeout' ? 'approve' : action, runId, nextRequest.requestId);
  try {
    await vi.waitFor(() => expect(manager.cancel).toHaveBeenCalledWith(sessionId));
    expect((await taskDb.runs.get(runId))?.status).toBe(status);
    expect(await scheduler.manual(taskId)).toBe(runId);
    await scheduler.due(taskId);
    expect(await taskDb.runs.where('taskId').equals(taskId).filter(row => row.status === 'skipped').count()).toBe(1);
    cancel.resolve();
    await control;
    expect(await scheduler.manual(taskId)).toBe(runId);
    expect(execute).toHaveBeenCalledTimes(1);
  } finally {
    cancel.resolve();
    original.resolve('late result');
    await control;
  }
  await vi.waitFor(async () => expect(await scheduler.manual(taskId)).not.toBe(runId));
  await vi.waitFor(async () => expect(await taskDb.runs.where('taskId').equals(taskId).filter(row => row.status === 'success').count()).toBe(1));
  expect((await taskDb.runs.get(runId))?.status).toBe(status);
  expect(execute).toHaveBeenCalledTimes(2);
});

it('keeps the task occupied while cancellation is still cleaning up the session', async () => {
  const cancel = Promise.withResolvers<void>();
  const execute = vi.fn(async () => 'next');
  const scheduler = new TaskScheduler(execute, async () => {});
  const taskId = await scheduler.save({
    name: run.name, model: run.model, approvalPolicy: 'ask', instruction: 'Read the page',
    schedule: { kind: 'interval', anchor: start, minutes: 1, zone: 'UTC' },
  });
  await taskDb.runs.update(run.id, { taskId });
  manager.cancel.mockImplementationOnce(() => cancel.promise);
  const control = handleRunControl('stop', run.id);
  try {
    await vi.waitFor(() => expect(manager.cancel).toHaveBeenCalledWith(run.sessionId));
    expect(await scheduler.manual(taskId)).toBe(run.id);
    expect(execute).not.toHaveBeenCalled();
  } finally {
    cancel.resolve();
    await control;
  }
  expect(await scheduler.manual(taskId)).not.toBe(run.id);
  await vi.waitFor(async () => expect(await taskDb.runs.where('status').equals('success').count()).toBe(1));
});
