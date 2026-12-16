import { isChineseEnglishOnly, type Service } from './ball';

type Valid = () => boolean;
type Entry = { text: string; subscribers: Valid[]; resolve: (text: string) => void; reject: (error: unknown) => void };
export type Cached = (values: (string | null)[]) => void;
type Send = (texts: string[], signal: AbortSignal, cached: Cached) => Promise<(string | null)[]>;

export function batchLimits(service: Service) {
  if (service === 'google' || service === 'microsoft' || service === 'vivaldi')
    return { slots: 32, parallel: 3, characters: 1800 };
  if (['volcengine', 'so360', 'iTranslate'].includes(service))
    return { slots: 4, parallel: 2, characters: 650 };
  if (['alibaba', 'pons', 'lara'].includes(service))
    return { slots: 10, parallel: 2, characters: 880 };
  if (service === 'chat' || service === 'model')
    return { slots: 4, parallel: 2, characters: 1400 };
  return { slots: 1, parallel: 2, characters: 1800 };
}

// 同一轮收集可见段落。网络并发按批计数，不能由文本节点个数决定。
export class TranslationQueue {
  private readonly limits;
  private readonly controller = new AbortController();
  private readonly pending = new Map<string, { result: Promise<string>; subscribers: Valid[] }>();
  private readonly waiting: Entry[] = [];
  private scheduled = false;
  private active = 0;
  private paused = false;
  private blocked?: Error;

  readonly chineseEnglishOnly;
  constructor(service: Service, private send: Send) {
    this.chineseEnglishOnly = isChineseEnglishOnly(service);
    this.limits = batchLimits(service);
  }

  get capacity() {
    return this.limits.slots * this.limits.parallel;
  }

  async translate(text: string, valid: Valid = () => true) {
    const values = await Promise.all(text.split('\n').map(t => this.enqueue(t, valid)));
    return values.join('\n');
  }

  pause(paused: boolean) {
    this.paused = paused;
    if (!paused) {
      this.blocked = undefined;
      this.schedule();
    }
  }

  stop() {
    this.controller.abort();
    this.rejectWaiting(new Error('cancelled'));
  }

  private rejectWaiting(error: Error) {
    for (const entry of this.waiting.splice(0)) entry.reject(error);
  }

  private enqueue(text: string, valid: Valid) {
    this.controller.signal.throwIfAborted();
    if (this.blocked) throw this.blocked;
    const pending = this.pending.get(text);
    if (pending) {
      pending.subscribers.push(valid);
      return pending.result;
    }
    const subscribers = [valid];
    const result = new Promise<string>((resolve, reject) => {
      this.waiting.push({ text, resolve, reject, subscribers });
    }).finally(() => this.pending.delete(text));
    this.pending.set(text, { result, subscribers });
    this.schedule();
    return result;
  }

  private schedule() {
    if (this.scheduled || this.paused || !this.waiting.length) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      const { slots, characters, parallel } = this.limits;
      while (!this.paused && this.active < parallel && this.waiting.length) {
        let count = 1;
        let size = this.waiting[0].text.length;
        while (count < slots && count < this.waiting.length) {
          size += this.waiting[count].text.length;
          if (size > characters) break;
          count++;
        }
        const batch = this.waiting.splice(0, count).filter(entry => {
          if (entry.subscribers.some(valid => valid())) return true;
          entry.reject(Error('cancelled'));
          return false;
        });
        if (batch.length) void this.dispatch(batch);
      }
    });
  }

  private async dispatch(batch: Entry[]) {
    this.active++;
    try {
      const values = await this.send(batch.map(item => item.text), this.controller.signal, cached => {
        if (this.controller.signal.aborted || cached.length !== batch.length) return;
        cached.forEach((value, i) => {
          if (typeof value === 'string' && value.trim()) batch[i].resolve(value.replace(/[\r\n]+/g, ' ').trim());
        });
      });
      this.controller.signal.throwIfAborted();
      if (values.length !== batch.length) throw Error('failed');
      batch.forEach(({ resolve, reject }, i) => {
        const value = values[i];
        if (typeof value !== 'string' || !value.trim()) reject(Error('failed'));
        else resolve(value.replace(/[\r\n]+/g, ' ').trim());
      });
    } catch (error) {
      if (error instanceof Error && ['quota', 'unsupported'].includes(error.message)) {
        this.blocked = error;
        this.rejectWaiting(error);
      }
      batch.forEach(item => item.reject(error));
    } finally {
      this.active--;
      this.schedule();
    }
  }
}
