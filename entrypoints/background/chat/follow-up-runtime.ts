import type { FollowUpAction, FollowUpSuggestionView } from '@/lib/ipc/protocol';
import { followUpStore, type FollowUpKey } from '@/lib/persistence/follow-up-store';
import { followUpSettings, memorySettings, resolveFollowUpSettings, type ModelIdentity } from '@/lib/persistence/storage';
import { acquireKeepAlive, releaseKeepAlive } from '../lifecycle/keepalive';

type Generate = (model: ModelIdentity | null, memoryEnabled: boolean, signal: AbortSignal) =>
  Promise<{ text: string; usedMemory: boolean } | null>;

/** Only pending operations occupy memory. IndexedDB owns every reply's durable state. */
export class FollowUpRuntime {
  private pending = new Map<string, Set<AbortController>>();
  private reads = new Map<string, symbol>();

  private memoryRequests = new Set<AbortController>();
  private memoryRevision = 0;
  private pendingRevocations = 0;
  private revoking?: Promise<void>;

  /** Keep a failed revocation pending. No read or claim may cross it until IDB recovers. */
  private async flushRevocations(): Promise<void> {
    if (!this.pendingRevocations) return;
    this.revoking ??= (async () => {
      while (this.pendingRevocations > 0) {
        await followUpStore.invalidateMemory();
        this.pendingRevocations--;
      }
    })().finally(() => { this.revoking = undefined; });
    await this.revoking;
  }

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
        for (const request of this.memoryRequests) request.abort();
        this.reads.clear();
        for (const id of viewedSessions()) this.publish(id, null);
        this.pendingRevocations++;
        void this.flushRevocations().catch(reportFollowUpError);
      }
      refreshViews();
    });
    return () => { unwatchFeature(); unwatchMemory(); };
  }

  constructor(
    private readonly source: (sessionId: string) => Promise<string | undefined>,
    private readonly publish: (sessionId: string, suggestion: FollowUpSuggestionView | null) => void,
  ) {}

  private async scoped<T>(id: string, run: (request: AbortController) => Promise<T>) {
    const group = this.pending.get(id) ?? new Set<AbortController>();
    const controller = new AbortController();
    group.add(controller);
    this.pending.set(id, group);
    try {
      return await run(controller);
    } finally {
      this.memoryRequests.delete(controller);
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
      await this.scoped(key.sessionId, async request => {
        const { signal } = request;
        const revision = this.memoryRevision;
        await this.flushRevocations();
        const settings = resolveFollowUpSettings(await followUpSettings.getValue());
        if (!settings.enabled || signal.aborted) return;
        const claim = await followUpStore.claim(key);
        if (claim === null || signal.aborted) return;
        const memory = await memorySettings.getValue();
        if (signal.aborted || (memory.enabled && revision !== this.memoryRevision)) return;
        if (memory.enabled) this.memoryRequests.add(request);
        const result = await generate(settings.model, memory.enabled, signal);
        if (!result || signal.aborted || key.sourceEntryId !== await this.source(key.sessionId)) return;
        const enabled = resolveFollowUpSettings(await followUpSettings.getValue()).enabled;
        if (!enabled || signal.aborted) return;
        if (result.usedMemory) {
          const latest = await memorySettings.getValue();
          if (!latest.enabled || latest.followUpEpoch !== memory.followUpEpoch) return;
        }
        await followUpStore.finish(key, claim, result,
          () => !signal.aborted && (!result.usedMemory || revision === this.memoryRevision), memory.followUpEpoch);
        if (!signal.aborted) await this.refresh(key.sessionId);
      });
    } finally {
      releaseKeepAlive();
    }
  }

  async consume(key: FollowUpKey, action: FollowUpAction, isViewing = () => true) {
    const applied = await this.scoped(key.sessionId, async ({ signal }) => {
      const revision = this.memoryRevision;
      await this.flushRevocations();
      const [source, settings, memory] = await Promise.all([
        this.source(key.sessionId), followUpSettings.getValue(), memorySettings.getValue(),
      ]);
      if (source !== key.sourceEntryId || !resolveFollowUpSettings(settings).enabled) return false;
      return followUpStore.consume(key, action, () => !signal.aborted && revision === this.memoryRevision && isViewing(), memory.enabled, memory.followUpEpoch);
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
      await this.flushRevocations();
      const settings = resolveFollowUpSettings(await followUpSettings.getValue());
      const sourceEntryId = settings.enabled ? await this.source(sessionId) : undefined;
      const memory = sourceEntryId ? await memorySettings.getValue() : undefined;
      const view = sourceEntryId && memory
        ? await followUpStore.read({ sessionId, sourceEntryId }, memory.enabled, memory.followUpEpoch) : null;
      if (this.reads.get(sessionId) === ticket) this.publish(sessionId, view);
    } finally {
      if (this.reads.get(sessionId) === ticket) this.reads.delete(sessionId);
    }
  }
}

export function reportFollowUpError(error: unknown) {
  console.warn('[follow-up]', error);
}
