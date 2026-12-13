import type { Reading } from './ball';
type Part = { node: Text; source: string; displayed?: string };
const maxConcurrent = 8;
type Block = {
  root: Element;
  parts: Part[];
  translation?: string[];
  extra?: HTMLElement;
  busy?: boolean;
  failed?: boolean;
};
export type Progress = { total: number; done: number; failed: number; paused: boolean; error?: string };
const skip =
  'script,style,noscript,template,code,pre,kbd,samp,math,svg,.katex,.MathJax,textarea,input,select,[contenteditable]:not([contenteditable=false]),[translate=no],[hidden],[aria-hidden=true],cebian-page-actions,[data-cebian-translation]';
const blocks =
  'p,h1,h2,h3,h4,h5,h6,li,dt,dd,blockquote,td,th,figcaption,caption,div,section,article,main,body,button';
export function alreadyTarget(text: string, lang: string) {
  if (!/\p{L}/u.test(text)) return true;
  if (lang.startsWith('zh')) return /\p{Script=Han}/u.test(text) && !/[ぁ-ヿ]|[a-z]{5}\s+[a-z]{3}/i.test(text);
  if (lang.startsWith('ja')) return /[ぁ-ヿ]/.test(text);
  if (lang.startsWith('ko')) return /[가-힣]/.test(text);
  if (lang.startsWith('en'))
    return !/[^\p{ASCII}\p{Punctuation}\s]/u.test(text) && /\b(the|this|is|and|with|it|of|to)\b/i.test(text);
  return false;
}
export class Reader {
  private records = new Map<Element, Block>();
  private near = new Set<Element>();
  private mode: Reading = 'both';
  private active = false;
  private paused = false;
  private error?: string;
  private running = 0;
  private timer = 0;
  private observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) e.isIntersecting ? this.near.add(e.target) : this.near.delete(e.target);
      this.pump();
    },
    { rootMargin: '600px' },
  );
  private mutations = new MutationObserver(() => {
    if (!this.timer)
      this.timer = window.setTimeout(() => {
        this.timer = 0;
        this.scan();
      }, 120);
  });
  constructor(
    private lang: string,
    private whole: boolean,
    private request: (s: string) => Promise<string>,
    private report: (p: Progress) => void,
  ) {}
  show(mode: Reading) {
    this.mode = mode;
    if (!this.active) {
      this.active = true;
      this.scan();
      return;
    }
    this.withoutTranslations(() => {});
  }
  private watch() {
    if (this.active)
      this.mutations.observe(document.body, { childList: true, characterData: true, subtree: true });
  }
  private clear(b: Block) {
    b.extra?.remove();
    for (const p of b.parts) {
      if (p.displayed !== undefined && p.node.data === p.displayed) p.node.data = p.source;
      p.displayed = undefined;
    }
  }
  private render(b: Block) {
    if (
      !b.translation ||
      !b.root.isConnected ||
      b.parts.some((p) => p.node.data !== p.source || !b.root.contains(p.node))
    )
      return;
    if (this.mode === 'both') {
      const normalized = (value: string) => value.replace(/\s+/g, ' ').trim();
      if (b.translation.every((s, i) => normalized(s) === normalized(b.parts[i].source))) return;
      const el = document.createElement('span');
      el.dataset.cebianTranslation = '';
      el.lang = this.lang;
      el.style.cssText = 'display:block;margin:.3em 0;line-height:inherit;white-space:pre-wrap';
      el.textContent = b.translation.join(' ');
      b.parts.at(-1)!.node.parentElement === b.root ? b.parts.at(-1)!.node.after(el) : b.root.append(el);
      b.extra = el;
    } else
      b.parts.forEach((p, i) => {
        p.node.data = p.displayed = p.source.replace(p.source.trim(), () => b.translation![i]);
      });
  }
  withoutTranslations<T>(fn: () => T) {
    this.mutations.disconnect();
    this.records.forEach((b) => this.clear(b));
    try {
      return fn();
    } finally {
      this.records.forEach((b) => this.render(b));
      this.watch();
    }
  }
  private scan() {
    if (!this.active) return;
    this.mutations.disconnect();
    const found = new Map<Element, Part[]>();
    const parts = new Map<Text, Part>();
    this.records.forEach((b) => b.parts.forEach((p) => parts.set(p.node, p)));
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      const parent = n.parentElement;
      if (
        !parent ||
        !n.data.trim() ||
        parent.closest(skip) ||
        (!this.whole && parent.closest('nav,footer,menu,[role=navigation],[role=menu]'))
      )
        continue;
      const old = parts.get(n);
      const source = old?.displayed === n.data ? old.source : n.data;
      if (
        alreadyTarget(source, this.lang) ||
        (parent.closest('[lang]')?.getAttribute('lang')?.split('-')[0] === this.lang.split('-')[0] &&
          !/[^\x00-\x7F]/.test(source) &&
          !this.lang.startsWith('zh'))
      )
        continue;
      const root = parent.closest(blocks) ?? parent;
      if (!found.has(root)) found.set(root, []);
      found.get(root)!.push({ node: n, source });
    }
    for (const [root, b] of this.records) {
      const next = found.get(root);
      if (
        next &&
        next.length === b.parts.length &&
        next.every((p, i) => p.node === b.parts[i].node && p.source === b.parts[i].source)
      ) {
        found.delete(root);
        if (this.mode === 'both' && b.translation && !b.extra?.isConnected) this.render(b);
        continue;
      }
      this.clear(b);
      this.records.delete(root);
      this.observer.unobserve(root);
      this.near.delete(root);
    }
    for (const [root, ps] of found) {
      this.records.set(root, { root, parts: ps });
      this.observer.observe(root);
    }
    this.watch();
    this.pump();
  }
  pause(value: boolean) {
    this.paused = value;
    this.pump();
  }
  retry() {
    this.error = undefined;
    this.records.forEach((b) => {
      b.failed = false;
    });
    this.pause(false);
  }
  private pump() {
    if (!this.active) return;
    const list = [...this.records.values()];
    this.report({
      total: list.length,
      done: list.filter((b) => b.translation).length,
      failed: list.filter((b) => b.failed).length,
      paused: this.paused,
      error: this.error,
    });
    if (this.paused || this.running >= maxConcurrent) return;
    const visible: Block[] = [];
    const prefetch: Block[] = [];
    for (const root of this.near) {
      const b = this.records.get(root);
      if (!b || b.busy || b.failed || b.translation) continue;
      const { top, bottom } = root.getBoundingClientRect();
      (bottom > 0 && top < innerHeight ? visible : prefetch).push(b);
      if (visible.length >= maxConcurrent - this.running) break;
    }
    for (const b of [...visible, ...prefetch]) {
      if (this.running >= maxConcurrent) break;
      b.busy = true;
      this.running++;
      void this.run(b).finally(() => {
        b.busy = false;
        this.running--;
        if (
          !b.root.isConnected ||
          b.parts.some((p) => !b.root.contains(p.node) || p.node.data !== (p.displayed ?? p.source))
        )
          this.scan();
        else this.pump();
      });
    }
  }
  // Reuse the block's slot and borrow idle slots only. Wait for all workers
  // before retrying so a failed request cannot leave extra requests running.
  private async recover(segments: string[], valid: () => boolean) {
    const size = Math.min(4, Math.ceil(segments.length / 2));
    const lines: string[] = [];
    const batches = Array.from({ length: Math.ceil(segments.length / size) }, (_, i) => ({
      start: i * size,
      batch: segments.slice(i * size, (i + 1) * size),
    }));
    let failed = false;
    const worker = async () => {
      try {
        while (!failed && batches.length && valid() && !this.paused) {
          const { start, batch } = batches.shift()!;
          const result = await this.requestWithRetry(batch.join('\n'), () => !failed && valid());
          if (result === undefined) return;
          const parts = result.split(/\r?\n/).filter(s => s.trim());
          if (batch.length === 1) lines[start] = result;
          else if (parts.length === batch.length) {
            parts.forEach((part, i) => { lines[start + i] = part; });
          } else {
            batch.forEach((text, i) => batches.push({ start: start + i, batch: [text] }));
          }
        }
      } catch (error) {
        failed = true;
        throw error;
      }
    };
    const extra = Math.min(maxConcurrent - this.running, batches.length - 1);
    this.running += extra;
    try {
      const results = await Promise.allSettled(Array.from({ length: extra + 1 }, worker));
      const errors = results.filter(r => r.status === 'rejected').map(r => r.reason);
      if (errors.length) throw errors.find(e => e?.message === 'quota' || e?.message === 'unsupported') ?? errors[0];
      return lines;
    } finally {
      this.running -= extra;
    }
  }
  private async requestWithRetry(text: string, valid: () => boolean) {
    for (let i = 0; i < 3; i++) {
      if (!valid() || this.paused) return;
      try {
        const result = await this.request(text);
        if (!result.trim()) throw Error('failed');
        return result;
      } catch (e) {
        if (i === 2 || (e instanceof Error && ['unsupported', 'quota'].includes(e.message))) throw e;
        await new Promise((resolve) => setTimeout(resolve, 400 * (i + 1)));
      }
    }
  }
  private async run(b: Block) {
    const valid = () =>
      this.active &&
      this.records.get(b.root) === b &&
      b.root.isConnected &&
      b.parts.every((p) => b.root.contains(p.node) && p.node.data === p.source);
    try {
      const segments = b.parts.map((p) => p.source.trim().replace(/\s+/g, ' '));
      const result = await this.requestWithRetry(segments.join('\n'), valid);
      if (!valid() || result === undefined) return;
      let lines = segments.length === 1 ? [result] : result.split(/\r?\n/).filter((s) => s.trim());
      if (lines.length !== segments.length) {
        lines = await this.recover(segments, valid);
        if (!valid() || this.paused || segments.some((_, index) => !lines[index])) return;
      }
      b.translation = lines;
      this.render(b);
    } catch (e) {
      if (!valid() || this.paused) return;
      if (e instanceof Error && ['unsupported', 'quota'].includes(e.message)) {
        this.error = e.message;
        this.paused = true;
      }
      b.failed = true;
    }
  }
  stop() {
    this.active = false;
    clearTimeout(this.timer);
    this.timer = 0;
    this.mutations.disconnect();
    this.observer.disconnect();
    this.records.forEach((b) => this.clear(b));
    this.records.clear();
    this.near.clear();
  }
}
