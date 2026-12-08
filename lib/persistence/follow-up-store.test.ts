import 'fake-indexeddb/auto';
import { applySessionsTransactional, sessionTreeDb, toSessionRecord } from './db';
import { DexieSessionRepo } from './session-tree';

import { expect, it } from 'vitest';
import { followUpStore as store } from './follow-up-store';

async function createSession(id: string) {
  await applySessionsTransactional(() => ({ clearAll: false, toPut: [toSessionRecord({ id, createdAt: 1, updatedAt: 2, messages: [] })] }));
}

it('reserves a reply once and lets only one viewer consume its saved question', async () => {
  const key = { sessionId: 'two-viewers', sourceEntryId: 'reply' };
  await createSession(key.sessionId);
  const [a, b] = await Promise.all([store.claim(key), store.claim(key)]);
  expect([a, b].filter(epoch => epoch !== null)).toHaveLength(1);
  await store.finish(key, (a ?? b)!, { text: 'What next?', usedMemory: false }, () => true);
  expect(await store.read(key)).toEqual({ sourceEntryId: 'reply', text: 'What next?' });
  const results = await Promise.all([store.consume(key, 'accept', () => true), store.consume(key, 'dismiss', () => true)]);
  expect(results.sort()).toEqual([false, true]);
  expect(await store.read(key)).toBeNull();
  expect(await store.claim(key)).toBeNull();
});

it('memory revocation covers saved and outstanding requests across sessions, preserving plain questions', async () => {
  const saved = { sessionId: 'closed', sourceEntryId: 'personalized' };
  const slow = { sessionId: 'first', sourceEntryId: 'slow' };
  const plain = { sessionId: 'second', sourceEntryId: 'plain' };
  for (const key of [saved, slow, plain]) await createSession(key.sessionId);
  const [a, b, c] = await Promise.all([saved, slow, plain].map(key => store.claim(key)));
  await store.finish(saved, a!, { text: 'Saved?', usedMemory: true }, () => true);
  await store.invalidateMemory();
  await store.finish(slow, b!, { text: 'Late?', usedMemory: true }, () => true);
  await store.finish(plain, c!, { text: 'Plain?', usedMemory: false }, () => true);
  expect(await store.read(saved)).toBeNull();
  expect(await store.consume(saved, 'accept', () => true)).toBe(false);
  expect(await store.read(slow)).toBeNull();
  expect(await store.read(plain)).toEqual({ sourceEntryId: 'plain', text: 'Plain?' });
});

it.each(['delete', 'replace'] as const)('%s removes all reply state, including when the session ID is reused', async mode => {
  const record = toSessionRecord({ id: `cleanup-${mode}`, createdAt: 1, updatedAt: 2, messages: [] });
  const key = { sessionId: record.id, sourceEntryId: 'reused' };
  await applySessionsTransactional(() => ({ clearAll: false, toPut: [record] }));
  const epoch = await store.claim(key);
  await store.finish(key, epoch!, { text: 'Private?', usedMemory: true }, () => true);
  if (mode === 'delete') {
    await new DexieSessionRepo(sessionTreeDb).delete(record);
    expect(await store.claim({ ...key, sourceEntryId: 'late' })).toBeNull();
    await applySessionsTransactional(() => ({ clearAll: false, toPut: [record] }));
  } else await applySessionsTransactional(() => ({ clearAll: true, toPut: [record] }));
  expect(await store.read(key)).toBeNull();
  expect(await store.claim(key)).not.toBeNull();
});
