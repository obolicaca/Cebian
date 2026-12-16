import type { Reading } from './ball';
import type { TranslationQueue } from './translation-queue';
import type { Learning, Learned, Candidate } from './learning';
import { selectWords, markWords, type Mark } from './reader-learning';
export { wordData } from './reader-learning';
import { translationStyles, type TranslationStyle } from './translation-style';
type Part = {
  node: Text;
  source: string;
  displayed?: string;
  native: boolean;
  eligible: boolean;
  marker?: HTMLElement;
  order: number;
  marks?: Mark[];
};
type Learn = (sources: string[], base?: string[]) => Promise<Learned>;
const maxConcurrent = 8;
type Block = {
  root: Element;
  parts: Part[];
  translation?: string[];
  learned?: Learned;
  selected?: ReturnType<typeof selectWords>;
  extra?: HTMLElement;
  busy?: boolean;
  failed?: boolean;
};
export type Progress = { total: number; done: number; failed: number; paused: boolean; error?: string };
const skip =
  'script,style,noscript,template,code,pre,kbd,samp,math,svg,.katex,.MathJax,textarea,input,select,[contenteditable]:not([contenteditable=false]),[translate=no],[hidden],[inert],.notranslate,[aria-hidden=true],cebian-page-actions,[data-cebian-translation]';
const blocks =
  'p,h1,h2,h3,h4,h5,h6,li,dt,dd,blockquote,td,th,figcaption,caption,div,section,article,main,body,button';
export function alreadyTarget(text: string, lang: string) {
  if (!/\p{L}/u.test(text)) return true;
  if (lang.startsWith('zh'))
    return /\p{Script=Han}/u.test(text) && !/[ぁ-ヿ]|[a-z]{5}\s+[a-z]{3}/i.test(text);
  if (lang.startsWith('ja')) return /[ぁ-ヿ]/.test(text);
  if (lang.startsWith('ko')) return /[가-힣]/.test(text);
  if (lang.startsWith('en'))
    return !/[^\p{ASCII}\p{Punctuation}\s]/u.test(text) && /\b(the|this|is|and|with|it|of|to)\b/i.test(text);
  return false;
}
export class Reader {
  private style: ReturnType<typeof translationStyles>[TranslationStyle] = {};
  private learning?: Learning;
  private learn?: Learn;
  private needsBase = false;
  private generation = 0;
  private selection = '';
  private appearance = '';
  private resetFailure() {
    if (this.error) {
      this.paused = false;
      this.queue?.pause(false);
    }
    this.error = undefined;
    this.records.forEach((b) => {
      b.failed = false;
    });
  }
  private get originalOnly() {
    return this.mode === 'only' && this.learning?.density === 100;
  }
  private get learningActive() {
    return this.mode === 'only' && !!this.learning && !!this.learn;
  }
  configure(
    style: TranslationStyle,
    learning?: Learning,
    learn?: Learn,
    needsBase = false,
    revision = 0,
    color = '',
  ) {
    const l = learning;
    const selection = JSON.stringify(
      l &&
        learn && [
          l.lang,
          l.level,
          l.strategy,
          l.main,
          l.extra,
          l.types,
          l.domain,
          l.scope,
          l.model,
          l.independent,
          revision,
          needsBase,
        ],
    );
    const appearance = JSON.stringify([style, color, l?.form, l?.density, l?.repeat, l?.style, l?.color]);
    this.style = translationStyles(color)[style];
    const previousDensity = this.learning?.density;
    this.learning = learning;
    this.learn = learn;
    this.needsBase = needsBase;
    if (selection !== this.selection) {
      this.selection = selection;
      this.generation++;
      this.resetFailure();
      this.records.forEach((b) => {
        b.learned = undefined;
        b.selected = undefined;
      });
      if (this.active) {
        this.withoutTranslations(() => {});
        this.scan();
      }
    } else if (this.active && appearance !== this.appearance) {
      const endpoint = previousDensity !== l?.density && [previousDensity, l?.density].some(d => d === 0 || d === 100);
      if (endpoint && this.learningActive) {
        this.generation++;
        this.resetFailure();
      }
      this.records.forEach((b) => {
        b.selected = undefined;
      });
      this.withoutTranslations(() => {});
      if (endpoint && this.learningActive) this.pump();
    }
    this.appearance = appearance;
  }
  private records = new Map<Element, Block>();
  private near = new Set<Element>();
  private mode: Reading = 'both';
  private active = false;
  private paused = false;
  private error?: string;
  private running = 0;
  private timer = 0;
  private observer: IntersectionObserver;
  private mutations = new MutationObserver((changes) => {
    if (!changes.some(change => {
      if (change.type === 'characterData') {
        const part = this.byNode.get(change.target as Text);
        return !part || (part.displayed ?? part.source) !== change.target.nodeValue;
      }
      return change.removedNodes.length > 0 || [...change.addedNodes].some(
        node => !(node instanceof Element && node.hasAttribute('data-cebian-translation')),
      );
    })) return;
    if (!this.timer)
      this.timer = window.setTimeout(() => {
        this.timer = 0;
        this.scan();
      }, 50);
  });
  constructor(
    private lang: string,
    private whole: boolean,
    private request: (s: string, valid: () => boolean) => Promise<string>,
    private report: (p: Progress) => void,
    private queue?: TranslationQueue,
    private onDemand: boolean | 'learning' = false,
    private sourceLanguage = '',
  ) {
    this.observer = new IntersectionObserver((entries) => {
      for (const e of entries) e.isIntersecting ? this.near.add(e.target) : this.near.delete(e.target);
      this.pump();
    }, { rootMargin: onDemand ? '0px' : '600px' });
  }
  private byNode = new WeakMap<Text, Part>();
  private initial = true;
  private scheduled = false;
  private schedulePump() {
    if (this.scheduled || !this.active) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.pump();
    });
  }
  show(mode: Reading, paused = false) {
    const changed = this.mode !== mode;
    this.mode = mode;
    if (!this.active) {
      this.active = true;
      if (paused) {
        this.paused = true;
        this.queue?.pause(true);
      }
      this.scan();
      return;
    }
    this.withoutTranslations(() => {});
    if (changed && this.learning) {
      this.generation++;
      this.resetFailure();
      this.scan();
    }
  }
  private watch() {
    if (this.active)
      this.mutations.observe(document.body, { childList: true, characterData: true, subtree: true });
  }
  private clear(b: Block) {
    b.extra?.remove();
    for (const p of b.parts) {
      p.marker?.remove();
      p.marker = undefined;
      p.marks = undefined;
      if (p.displayed !== undefined && p.node.data === p.displayed) p.node.data = p.source;
      p.displayed = undefined;
    }
  }
  private render(b: Block) {
    if (this.originalOnly) return;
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
      Object.assign(el.style, this.style);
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
      this.reconcile();
      this.watch();
    }
  }
  private reconcile() {
    const opts = this.learning;
    if (!this.learningActive || !opts?.density || this.originalOnly) return;
    const groups: { b: Block; p: Part; index: number; words: Candidate[] }[] = [];
    for (const b of this.records.values()) {
      if (!b.translation || !b.learned) continue;
      b.selected ??= selectWords(
        b.learned,
        b.translation,
        b.parts.map((p) => p.eligible),
        opts,
        b.parts.map(p => p.source),
      );
      b.parts.forEach((p, index) => {
        const { words, text } = b.selected![index];
        if (words.length || p.marks?.length) groups.push({ b, p, index, words });
        else if (p.node.data === (p.displayed ?? p.source)) {
          const next = p.source.replace(p.source.trim(), () => text);
          if (p.node.data !== next) p.node.data = p.displayed = next;
        }
      });
    }
    const seen = new Map<string, number>();
    for (const { b, p, index, words } of groups.sort((a, b) => a.p.order - b.p.order)) {
      if (!b.root.contains(p.node) || p.node.data !== (p.displayed ?? p.source)) continue;
      const marks: Mark[] = [];
      for (const c of words) {
        const key = JSON.stringify([c.lemma.toLowerCase(), c.sense || c.meaning]);
        const count = seen.get(key) ?? 0;
        seen.set(key, count + 1);
        if ((opts.repeat === 'once' && count) || (opts.repeat === 'alternate' && count % 2)) continue;
        marks.push({ candidate: c, gloss: count === 0 && opts.repeat === 'first' });
      }
      if (
        p.marks &&
        marks.length === p.marks.length &&
        marks.every((m, i) => m.candidate === p.marks![i].candidate && m.gloss === p.marks![i].gloss)
      )
        continue;
      p.marks = marks;
      p.marker?.remove();
      const text = b.selected![index].text;
      if (marks.length) {
        p.marker = markWords(
          text,
          p.source,
          b.parts.map((x) => x.source),
          marks,
          opts,
        );
        p.node.data = p.displayed = '';
        p.node.after(p.marker);
      } else {
        p.marker = undefined;
        p.node.data = p.displayed = p.source.replace(p.source.trim(), () => text);
      }
    }
  }
  private scan() {
    if (!this.active) return;
    this.mutations.disconnect();
    const found = new Map<Element, Part[]>();
    const parts = this.byNode;
    this.byNode = new WeakMap();
    const main = !this.whole && document.querySelector?.('main:not([hidden]),[role=main]:not([hidden])');
    const scope = main || document.body;
    const thread = main && main.querySelector('shreddit-post [slot=text-body]') && main.querySelector('shreddit-comment-tree');
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let order = 0;
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      const parent = n.parentElement;
      const old = parts.get(n);
      const source = old?.displayed === n.data ? old.source : n.data;
      if (
        !parent ||
        !source.trim() ||
        parent.closest(skip) ||
        parent.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false ||
        (!this.whole && parent.closest('nav,footer,aside,menu,[role=navigation],[role=menu],[role=complementary]')) ||
        (thread && !parent.closest('shreddit-post [slot=title],shreddit-post [slot=text-body],shreddit-comment [slot=comment]'))
      )
        continue;
      const eligible =
        this.learningActive &&
        /\p{L}/u.test(source) &&
        !parent.closest('a,button,label,[role=button],[role=link],summary') &&
        (this.learning?.scope === 'all' ||
          !parent.closest('nav,footer,menu,aside,header,[role=navigation],[role=menu]'));
      const language = parent.closest('[lang]')?.getAttribute('lang')?.toLowerCase().split(/[-_]/)[0];
      if (this.queue?.chineseEnglishOnly && !this.sourceLanguage && (
        (language && !['en', 'und', 'zh'].includes(language)) ||
        /[ぁ-ヿ가-힣\p{Script=Cyrillic}\p{Script=Arabic}]/u.test(source)
      )) continue;
      const native = this.sourceLanguage ? !/\p{L}/u.test(source) :
        alreadyTarget(source, this.lang) ||
        (language === this.lang.split('-')[0] &&
          !/[^\x00-\x7F]/.test(source) &&
          !this.lang.startsWith('zh'));
      if (native && !eligible) continue;
      const root = parent.closest(blocks) ?? parent;
      if (!found.has(root)) found.set(root, []);
      found.get(root)!.push({ node: n, source, native, eligible, order: order++ });
    }
    for (const [root, b] of this.records) {
      const next = found.get(root);
      if (
        next &&
        next.length === b.parts.length &&
        next.every((p, i) => p.node === b.parts[i].node && p.source === b.parts[i].source)
      ) {
        found.delete(root);
        next.forEach((p, i) => {
          const old = b.parts[i];
          if (old.marker && p.node.nextSibling !== old.marker) {
            // A site may insert siblings or strip a marker during reconciliation.
            old.marker.remove();
            old.marker = undefined;
            old.marks = undefined;
            old.node.data = old.displayed = p.source.replace(p.source.trim(), () => b.translation![i]);
          }
          if (b.parts[i].eligible !== p.eligible) b.selected = undefined;
          b.parts[i].eligible = p.eligible;
          b.parts[i].order = p.order;
        });
        if (this.mode === 'both' && b.translation && !b.extra?.isConnected) this.render(b);
        continue;
      }
      // Toggling learning can insert or drop native-language parts in an otherwise
      // unchanged paragraph. Preserve the aligned translations of surviving nodes.
      if (next && b.translation && next.length !== b.parts.length) {
        const previous = new Map(
          b.parts.map((part, i) => [part.node, { source: part.source, text: b.translation![i] }]),
        );
        const retained = next.map((part) => {
          if (part.native) return part.source.trim();
          const old = previous.get(part.node);
          return old?.source === part.source ? old.text : undefined;
        });
        if (retained.every((line): line is string => line !== undefined)) {
          found.delete(root);
          this.clear(b);
          const replacement = { root, parts: next, translation: retained };
          this.records.set(root, replacement);
          this.render(replacement);
          continue;
        }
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
    for (const b of this.records.values()) for (const p of b.parts) this.byNode.set(p.node, p);
    this.reconcile();
    this.watch();
    this.pump();
  }
  pause(value: boolean) {
    if (!value && this.error) this.resetFailure();
    this.paused = value;
    this.queue?.pause(value);
    this.pump();
  }
  retry() {
    this.resetFailure();
    this.pause(false);
  }
  private pump() {
    if (!this.active) return;
    const list = [...this.records.values()];
    this.report({
      total: list.length,
      done: this.originalOnly ? list.length : list.filter((b) => b.translation).length,
      failed: list.filter((b) => b.failed).length,
      paused: this.paused,
      error: this.error,
    });
    const capacity = this.learningActive && this.learning?.density
      ? maxConcurrent
      : this.queue?.capacity ?? maxConcurrent;
    if (this.originalOnly || this.paused || this.running >= capacity) return;
    const visible: Block[] = [];
    const prefetch: Block[] = [];
    const rest: Block[] = [];
    // 首次调度不能依赖异步观察器，随后只测量靠近视口的元素。
    for (const b of list) {
      if (b.busy || b.failed || (b.translation && !this.shouldLearn(b))) continue;
      if (this.initial || this.near.has(b.root)) {
        const { top, bottom } = b.root.getBoundingClientRect();
        if (bottom > 0 && top < innerHeight) visible.push(b);
        else if (bottom > -600 && top < innerHeight + 600) prefetch.push(b);
        else rest.push(b);
      } else rest.push(b);
    }
    this.initial = false;
    const visibleOnly = this.onDemand === true ||
      (this.onDemand === 'learning' && this.learningActive && !!this.learning?.density);
    for (const b of visibleOnly ? visible : [...visible, ...prefetch, ...rest]) {
      if (this.running >= capacity) break;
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
        else this.schedulePump();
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
          const parts = result.split(/\r?\n/).filter((s) => s.trim());
          if (batch.length === 1) lines[start] = result;
          else if (parts.length === batch.length) {
            parts.forEach((part, i) => {
              lines[start + i] = part;
            });
          } else {
            batch.forEach((text, i) => batches.push({ start: start + i, batch: [text] }));
          }
        }
      } catch (error) {
        failed = true;
        throw error;
      }
    };
    const extra = Math.max(0, Math.min(maxConcurrent - this.running, batches.length - 1));
    this.running += extra;
    try {
      const results = await Promise.allSettled(Array.from({ length: extra + 1 }, worker));
      const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
      if (errors.length)
        throw errors.find((e) => e?.message === 'quota' || e?.message === 'unsupported') ?? errors[0];
      return lines;
    } finally {
      this.running -= extra;
    }
  }
  private async requestWithRetry(text: string, valid: () => boolean) {
    if (this.queue) return valid() && !this.paused ? this.request(text, valid) : undefined;
    return this.attempt(async () => {
      const result = await this.request(text, valid);
      if (!result.trim()) throw Error('failed');
      return result;
    }, valid);
  }
  private async attempt<T>(work: () => Promise<T>, valid: () => boolean) {
    for (let i = 0; i < 3; i++) {
      if (!valid() || this.paused) return;
      try {
        return await work();
      } catch (e) {
        if (i === 2 || (e instanceof Error && ['unsupported', 'quota'].includes(e.message))) throw e;
        await new Promise((resolve) => setTimeout(resolve, 400 * (i + 1)));
      }
    }
  }
  private shouldLearn(b: Block) {
    return this.learningActive && !!this.learning?.density && !this.originalOnly && !b.learned && b.parts.some((p) => p.eligible);
  }
  private async run(b: Block) {
    const generation = this.generation;
    const valid = () =>
      this.active &&
      generation === this.generation &&
      this.records.get(b.root) === b &&
      b.root.isConnected &&
      b.parts.every((p) => b.root.contains(p.node) && p.node.data === (p.displayed ?? p.source));
    try {
      if (this.learningActive && !this.learning?.density && b.parts.every(p => p.native)) {
        b.translation = b.parts.map(p => p.source.trim());
        return;
      }
      const segments = b.parts.map((p) => p.source.trim().replace(/\s+/g, ' '));
      if (
        this.shouldLearn(b) &&
        this.learn &&
        (b.translation || !this.needsBase || b.parts.every((p) => p.native))
      ) {
        const base = b.translation ?? (b.parts.every((p) => p.native) ? segments : undefined);
        const learn = this.learn;
        try {
          const result = await this.attempt(async () => {
            const output = await learn(segments, base);
            if (output.parts.length !== segments.length || output.parts.some((text) => !text.trim()))
              throw Error('failed');
            return output;
          }, valid);
          if (!valid() || !result) return;
          b.learned = result;
          b.translation = base ?? result.parts;
          this.clear(b);
          this.render(b);
          this.reconcile();
          return;
        } catch (error) {
          if (!valid() || this.paused) return;
          if (error instanceof Error && ['quota', 'unsupported'].includes(error.message)) throw error;
          // A failed supplement must never trigger another translation of a known base.
          b.learned = { parts: base ?? [], candidates: [], total: 0 };
          if (base) {
            b.translation = base;
            return;
          }
        }
      }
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
    this.queue?.stop();
    clearTimeout(this.timer);
    this.timer = 0;
    this.mutations.disconnect();
    this.observer.disconnect();
    this.records.forEach((b) => this.clear(b));
    this.records.clear();
    this.near.clear();
  }
}
