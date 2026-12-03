import 'fake-indexeddb/auto';
import Dexie, { liveQuery } from 'dexie';
import { expect, it, vi } from 'vitest';
import { sessionTreeDb, toSessionRecord, getTurnBookmarks, setTurnBookmarked } from '@/lib/persistence/db';
import { DexieSessionRepo } from '@/lib/persistence/session-tree';

it('persists concurrent and repeated choices per session, including after reopening', async () => {
  const record = toSessionRecord({ id: 'one', createdAt: 1, updatedAt: 1, messages: [] });
  await sessionTreeDb.sessions.bulkAdd([record, { ...record, id: 'two' }]);
  expect(await getTurnBookmarks('one')).toEqual([]);
  await Promise.all([
    setTurnBookmarked('one', 'a', true),
    setTurnBookmarked('one', 'b', true),
    setTurnBookmarked('one', 'a', true),
    setTurnBookmarked('two', 'a', true),
  ]);
  sessionTreeDb.close();
  await sessionTreeDb.open();
  expect((await getTurnBookmarks('one')).sort()).toEqual(['a', 'b']);
  await setTurnBookmarked('one', 'a', false);
  await setTurnBookmarked('one', 'a', false);
  expect(await getTurnBookmarks('one')).toEqual(['b']);
  await new DexieSessionRepo(sessionTreeDb).delete(record);
  await expect(setTurnBookmarked('one', 'b', true)).rejects.toThrow();
  expect(await getTurnBookmarks('one')).toEqual([]);
  expect(await getTurnBookmarks('two')).toEqual(['a']);
});

it('publishes bookmark changes and deletion to an open reader on another connection', async () => {
  const id = 'shared';
  const record = toSessionRecord({ id, createdAt: 1, updatedAt: 1, messages: [] });
  await sessionTreeDb.sessions.add(record);
  const peer = new Dexie(sessionTreeDb.name);
  await peer.open();
  let observed: string[] | undefined;
  const subscription = liveQuery(() => getTurnBookmarks(id)).subscribe(entries => { observed = entries; });
  try {
    await vi.waitFor(() => expect(observed).toEqual([]));
    await peer.table('sessions').update(id, { bookmarkedEntryIds: ['turn'] });
    await vi.waitFor(() => expect(observed).toEqual(['turn']));
    await peer.table('sessions').delete(id);
    await vi.waitFor(() => expect(observed).toEqual([]));
  } finally {
    subscription.unsubscribe();
    peer.close();
  }
});
