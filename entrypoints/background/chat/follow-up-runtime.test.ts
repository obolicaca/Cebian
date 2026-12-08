import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { followUpSettings, memorySettings } from '@/lib/persistence/storage';

import { followUpStore } from "@/lib/persistence/follow-up-store";

import { applySessionsTransactional, toSessionRecord } from '@/lib/persistence/db';
import { FollowUpRuntime } from './follow-up-runtime';

vi.mock('../lifecycle/keepalive', () => ({ acquireKeepAlive: vi.fn(), releaseKeepAlive: vi.fn() }));

async function createSession(id: string) {
  await applySessionsTransactional(() => ({ clearAll: false, toPut: [toSessionRecord({ id, createdAt: 1, updatedAt: 2, messages: [] })] }));
}

it('ignores a late provider response after a new turn starts and replays the next reply once', async () => {
  const sessionId = 'runtime';
  await createSession(sessionId);
  let source = 'first';
  const publish = vi.fn();
  const runtime = new FollowUpRuntime(async () => source, publish);
  const slow = Promise.withResolvers<{ text: string; usedMemory: boolean }>();
  const generate = vi.fn(() => slow.promise);
  const first = runtime.complete({ sessionId, sourceEntryId: source }, generate);
  await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
  runtime.changeSource(sessionId);
  source = 'second';
  slow.resolve({ text: 'Stale?', usedMemory: false });
  await first;
  const next = vi.fn(async () => ({ text: 'Current?', usedMemory: false }));
  await Promise.all([runtime.complete({ sessionId, sourceEntryId: source }, next), runtime.complete({ sessionId, sourceEntryId: source }, next)]);
  await runtime.refresh(sessionId);
  expect(publish).toHaveBeenLastCalledWith(sessionId, { sourceEntryId: 'second', text: 'Current?' });
  expect(next).toHaveBeenCalledTimes(1);
  source = 'first';
  await runtime.refresh(sessionId);
  expect(publish).toHaveBeenLastCalledWith(sessionId, null);
});

it('disabling generation aborts outstanding work and re-enabling restores only existing available replies', async () => {
  const id = 'preferences';
  await createSession(id);
  const publish = vi.fn();
  const runtime = new FollowUpRuntime(async () => 'reply', publish);
  const unwatch = runtime.watch(() => [id]);
  const slow = Promise.withResolvers<{ text: string; usedMemory: boolean }>();
  const generate = vi.fn((_model, _memory, signal: AbortSignal) => { expect(signal.aborted).toBe(false); return slow.promise; });
  try {
    const request = runtime.complete({ sessionId: id, sourceEntryId: 'reply' }, generate);
    await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
    await followUpSettings.setValue({ enabled: false, model: null });
    await followUpSettings.setValue({ enabled: true, model: null });
    await vi.waitFor(() => expect(generate.mock.calls[0][2].aborted).toBe(true));
    slow.resolve({ text: 'Obsolete?', usedMemory: false });
    await request;
    await runtime.refresh(id);
    expect(publish).toHaveBeenLastCalledWith(id, null);
    expect(await runtime.consume({ sessionId: id, sourceEntryId: 'reply' }, 'accept')).toBe(false);
  } finally { unwatch(); }
});

it('a cold worker rejects a personalized question if memory was switched off and back on while it was gone', async () => {
  const id = 'cold-worker';
  await createSession(id);
  const publish = vi.fn();
  const worker = () => new FollowUpRuntime(async () => 'reply', publish);
  await memorySettings.setValue({ enabled: true });
  await worker().complete({ sessionId: id, sourceEntryId: 'reply' }, async () => ({ text: 'Personal?', usedMemory: true }));
  expect(publish).toHaveBeenLastCalledWith(id, { sourceEntryId: 'reply', text: 'Personal?' });
  const disabled = { enabled: false, followUpEpoch: crypto.randomUUID() };
  await memorySettings.setValue(disabled);
  await memorySettings.setValue({ ...disabled, enabled: true });
  const fresh = worker();
  await fresh.refresh(id);
  expect(publish).toHaveBeenLastCalledWith(id, null);
  expect(await fresh.consume({ sessionId: id, sourceEntryId: 'reply' }, 'accept')).toBe(false);
});

it('revokes memory-enabled work before a provider can receive prepared notes', async () => {
  const id = 'revoke-during-preparation';
  await createSession(id);
  await memorySettings.setValue({ enabled: true });
  const worker = new FollowUpRuntime(async () => 'reply', vi.fn());
  const unwatch = worker.watch(() => []);
  const preparing = Promise.withResolvers<AbortSignal>();
  const ready = Promise.withResolvers<void>();
  const provider = vi.fn();
  try {
    const work = worker.complete({ sessionId: id, sourceEntryId: 'reply' }, async (_model, enabled, signal) => {
      expect(enabled).toBe(true);
      preparing.resolve(signal);
      await ready.promise;
      if (!signal.aborted) provider();
      return null;
    });
    const signal = await preparing.promise;
    await memorySettings.setValue({ enabled: false });
    await memorySettings.setValue({ enabled: true });
    ready.resolve();
    await work;
    expect(signal.aborted).toBe(true);
    expect(provider).not.toHaveBeenCalled();
  } finally { ready.resolve(); unwatch(); }
});

it('hides saved suggestions while epoch storage fails and retries the write on the next read', async () => {
  const id = 'retry-memory-write';
  const key = { sessionId: id, sourceEntryId: 'private' };
  await createSession(id);
  await memorySettings.setValue({ enabled: true });
  const publish = vi.fn();
  const runtime = new FollowUpRuntime(async () => key.sourceEntryId, publish);
  await runtime.complete(key, async () => ({ text: 'Private?', usedMemory: true }));
  expect(publish).toHaveBeenLastCalledWith(id, { sourceEntryId: 'private', text: 'Private?' });
  const write = vi.spyOn(followUpStore, 'invalidateMemory').mockRejectedValue(new Error('IDB unavailable'));
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const unwatch = runtime.watch(() => [id]);
  try {
    await memorySettings.setValue({ enabled: false });
    await memorySettings.setValue({ enabled: true });
    await vi.waitFor(() => expect(write).toHaveBeenCalled());
    expect(publish).toHaveBeenLastCalledWith(id, null);
    write.mockRestore();
    await runtime.refresh(id);
    expect(await followUpStore.read(key)).toBeNull();
    expect(publish).toHaveBeenLastCalledWith(id, null);
  } finally { unwatch(); write.mockRestore(); log.mockRestore(); }
});
