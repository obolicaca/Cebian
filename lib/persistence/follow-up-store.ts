import type { FollowUpAction, FollowUpSuggestionView } from '@/lib/ipc/protocol';
import { db } from './db';

export interface FollowUpKey { sessionId: string; sourceEntryId: string }
export interface FollowUpRow extends FollowUpKey {
  status: 'attempted' | 'available' | FollowUpAction;
  attemptId?: string;
  text?: string;
  memoryEpoch?: number;
  preferenceEpoch?: string;
}

function id(key: FollowUpKey): [string, string] {
  return [key.sessionId, key.sourceEntryId];
}

async function memoryEpoch(): Promise<number> {
  return (await db.followUpEpochs.get('memory'))?.epoch ?? 0;
}

interface Claim { attemptId: string; epoch: number }

export const followUpStore = {
  invalidateMemory() {
    return db.transaction('rw', db.followUpEpochs, async () => {
      await db.followUpEpochs.put({ id: 'memory', epoch: (await memoryEpoch()) + 1 });
    });
  },

  claim(key: FollowUpKey): Promise<Claim | null> {
    return db.transaction('rw', db.sessions, db.followUps, db.followUpEpochs, async () => {
      if (!(await db.sessions.where('id').equals(key.sessionId).count()) || await db.followUps.get(id(key))) return null;
      const attemptId = crypto.randomUUID();
      await db.followUps.add({ ...key, status: 'attempted', attemptId });
      return { attemptId, epoch: await memoryEpoch() };
    });
  },

  finish(key: FollowUpKey, claim: Claim, result: { text: string; usedMemory: boolean }, current: () => boolean, preferenceEpoch?: string) {
    return db.transaction('rw', db.followUps, db.followUpEpochs, async () => {
      const row = await db.followUps.get(id(key));
      if (result.usedMemory && claim.epoch !== await memoryEpoch()) return;
      if (row?.status !== 'attempted' || row.attemptId !== claim.attemptId || !result.text.trim() || !current()) return;
      await db.followUps.put({ ...key, status: 'available', text: result.text.trim(),
        ...(result.usedMemory && { memoryEpoch: claim.epoch, preferenceEpoch }) });
    });
  },

  read(key: FollowUpKey, memoryEnabled = true, preferenceEpoch?: string): Promise<FollowUpSuggestionView | null> {
    return db.transaction('r', db.followUps, db.followUpEpochs, async () => {
      const row = await db.followUps.get(id(key));
      if (row?.memoryEpoch !== undefined && (!memoryEnabled || row.preferenceEpoch !== preferenceEpoch || row.memoryEpoch !== await memoryEpoch())) return null;
      return row?.status === 'available' && row.text ? { sourceEntryId: key.sourceEntryId, text: row.text } : null;
    });
  },

  consume(key: FollowUpKey, action: FollowUpAction, current: () => boolean, memoryEnabled = true, preferenceEpoch?: string): Promise<boolean> {
    return db.transaction('rw', db.followUps, db.followUpEpochs, async () => {
      if (!(await this.read(key, memoryEnabled, preferenceEpoch)) || !current()) return false;
      await db.followUps.put({ ...key, status: action });
      return true;
    });
  },
};
