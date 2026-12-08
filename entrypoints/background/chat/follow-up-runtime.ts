import type { FollowUpAction, FollowUpSuggestionView } from '@/lib/ipc/protocol';
import { followUpStore, type FollowUpKey } from '@/lib/persistence/follow-up-store';
import { followUpSettings, memorySettings, resolveFollowUpSettings, type MemorySettings, type ModelIdentity } from '@/lib/persistence/storage';
import { acquireKeepAlive, releaseKeepAlive } from '../lifecycle/keepalive';

type Generate = (model: ModelIdentity | null, memoryEnabled: boolean, signal: AbortSignal) =>
  Promise<{ text: string; usedMemory: boolean } | null>;

function preferenceEpoch(memory: MemorySettings & { followUpEpoch?: string }) {
  return memory.followUpEpoch;
}

/** Only pending operations occupy memory. IndexedDB owns every reply's durable state. */
export class FollowUpRuntime {
  private pending = new Map<string, Set<AbortController>>();
  private reads = new Map<string, symbol>();

  private memoryRevision = 0;
  private memoryWrites: Promise<unknown> = Promise.resolve();

  watch(viewedSessions: () => Iterable<string>) {
    const refreshViews = () => {
      for (const id of viewedSessions()) void this.refresh(id).catch(reportFollowUpError);
    };
    const unwatchFeature = followUpSettings.watch(value => {
      if (!resolveFollowUpSettings(value).enabled) {
        for (const id of new Set([...this.pending.keys(), ...viewedSessions()])) this.changeSource(id);
      } else refreshViews();
    });
    const unwatchMemory = memorySettings.watch((value, previous) => {
      if (!value.enabled && previous.enabled) {
        this.memoryRevision++;
        this.reads.clear();
        this.memoryWrites = this.memoryWrites.then(() => followUpStore.invalidateMemory());
        void this.memoryWrites.catch(reportFollowUpError);
      }
      refreshViews();
    });
    return () => { unwatchFeature(); unwatchMemory(); };
  }

  constructor(
    private readonly source: (sessionId: string) => Promise<string | undefined>,
    private readonly publish: (sessionId: string, suggestion: FollowUpSuggestionView | null) => void,
  ) {}

  private async scoped<T>(id: string, run: (signal: AbortSignal) => Promise<T>) {
    const group = this.pending.get(id) ?? new Set<AbortController>();
    const controller = new AbortController();
    group.add(controller);
    this.pending.set(id, group);
    try {
      return await run(controller.signal);
    } finally {
      group.delete(controller);
      if (!group.size && this.pending.get(id) === group) this.pending.delete(id);
    }
  }

  changeSource(id: string) {
    for (const controller of this.pending.get(id) ?? []) controller.abort();
    this.reads.delete(id);
    this.publish(id, null);
  }

  async complete(key: FollowUpKey, generate: Generate) {
    acquireKeepAlive();
    try {
      await this.scoped(key.sessionId, async signal => {
        const revision = this.memoryRevision;
        await this.memoryWrites;
        const settings = resolveFollowUpSettings(await followUpSettings.getValue());
        if (!settings.enabled || signal.aborted) return;
        const claim = await followUpStore.claim(key);
        if (claim === null || signal.aborted) return;
        const memory = await memorySettings.getValue();
        if (signal.aborted) return;
        const result = await generate(settings.model, memory.enabled, signal);
        if (!result || signal.aborted || key.sourceEntryId !== await this.source(key.sessionId)) return;
        const enabled = resolveFollowUpSettings(await followUpSettings.getValue()).enabled;
        if (!enabled || signal.aborted) return;
        if (result.usedMemory) {
          const latest = await memorySettings.getValue();
          if (!latest.enabled || preferenceEpoch(latest) !== preferenceEpoch(memory)) return;
        }
        await followUpStore.finish(key, claim, result,
          () => !signal.aborted && (!result.usedMemory || revision === this.memoryRevision), preferenceEpoch(memory));
        if (!signal.aborted) await this.refresh(key.sessionId);
      });
    } finally {
      releaseKeepAlive();
    }
  }

  async consume(key: FollowUpKey, action: FollowUpAction, isViewing = () => true) {
    const applied = await this.scoped(key.sessionId, async signal => {
      const revision = this.memoryRevision;
      await this.memoryWrites;
      const [source, settings, memory] = await Promise.all([
        this.source(key.sessionId), followUpSettings.getValue(), memorySettings.getValue(),
      ]);
      if (source !== key.sourceEntryId || !resolveFollowUpSettings(settings).enabled) return false;
      return followUpStore.consume(key, action, () => !signal.aborted && revision === this.memoryRevision && isViewing(), memory.enabled, preferenceEpoch(memory));
    });
    if (applied) {
      this.reads.delete(key.sessionId);
      await this.refresh(key.sessionId).catch(reportFollowUpError);
    }
    return applied;
  }

  async refresh(sessionId: string) {
    const ticket = Symbol();
    this.reads.set(sessionId, ticket);
    try {
      await this.memoryWrites;
      const [sourceEntryId, settings, memory] = await Promise.all([
        this.source(sessionId), followUpSettings.getValue(), memorySettings.getValue(),
      ]);
      const view = sourceEntryId && resolveFollowUpSettings(settings).enabled
        ? await followUpStore.read({ sessionId, sourceEntryId }, memory.enabled, preferenceEpoch(memory)) : null;
      if (this.reads.get(sessionId) === ticket) this.publish(sessionId, view);
    } finally {
      if (this.reads.get(sessionId) === ticket) this.reads.delete(sessionId);
    }
  }
}

export function reportFollowUpError(error: unknown) {
  console.warn('[follow-up]', error);
}
