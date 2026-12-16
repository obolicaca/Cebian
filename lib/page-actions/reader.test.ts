import { afterEach, expect, it, vi } from 'vitest';
import { Reader, wordData } from './reader';
import { TranslationQueue } from './translation-queue';
import { resolveLearning, type Learned } from './learning';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function paragraph(
  translate: (text: string) => Promise<string>,
  texts = ['A garden'],
  separate = false,
  configure?: (reader: Reader) => void,
  intersect = true,
  onDemand: boolean | 'learning' = false,
) {
  const parent = {
    getBoundingClientRect: () => ({ top: 0, bottom: 50 }),
    closest: (s: string) => (s.startsWith('p,') ? parent : null),
    isConnected: true,
    contains: () => true,
  };
  const after = new Map<number, HTMLElement>();
  const words: HTMLElement[] = [];
  const nodes = texts.map((data, i) => {
    const root = separate
      ? {
          ...parent,
          closest: (s: string): unknown => (s.startsWith('p,') ? root : null),
          getBoundingClientRect: () => ({ top: i ? 20 : 950, bottom: i ? 60 : 980 }),
        }
      : parent;
    return {
      data,
      parentElement: root,
      after(el: HTMLElement) {
        after.set(i, el);
        el.remove = () => {
          after.delete(i);
        };
      },
    };
  });
  vi.stubGlobal('innerHeight', 800);
  let observe = () => {};
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(cb: Function) {
        observe = () => cb(nodes.map((n) => ({ isIntersecting: true, target: n.parentElement })));
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 });
  vi.stubGlobal('document', {
    body: {},
    createElement() {
      const children: (HTMLElement | string)[] = [];
      return {
        dataset: {},
        style: {},
        setAttribute() {},
        append(...args: (HTMLElement | string)[]) {
          children.push(...args);
          for (const arg of args) if (typeof arg !== 'string' && wordData.has(arg)) words.push(arg);
        },
        get textContent(): string {
          return children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
        },
        set textContent(text: string) {
          children.splice(0, children.length, text);
        },
      };
    },
    createTreeWalker() {
      let index = 0;
      return {
        nextNode() {
          return nodes[index++] ?? null;
        },
      };
    },
  });
  const reader = new Reader('zh-CN', false, translate, () => {}, undefined, onDemand);
  configure?.(reader);
  reader.show('only');
  if (intersect) observe();
  return {
    reader,
    words,
    node: nodes[0],
    nodes,
    parent,
    visible: () => nodes.map((n, i) => n.data + (after.get(i)?.textContent ?? '')),
  };
}
it('limits main reading to the page landmark and keeps the full page option', () => {
  const request = vi.fn(async (text: string) => text);
  const { reader } = paragraph(request, ['Visible'], false, () => {
    document.querySelector = vi.fn().mockReturnValue({ querySelector: () => null });
    vi.spyOn(document, 'createTreeWalker');
  });
  const main = document.querySelector('main');
  expect(document.createTreeWalker).toHaveBeenCalledWith(main, NodeFilter.SHOW_TEXT);
  reader.stop();
  const whole = new Reader('zh-CN', true, request, () => {});
  whole.show('both');
  expect(document.createTreeWalker).toHaveBeenLastCalledWith(document.body, NodeFilter.SHOW_TEXT);
  whole.stop();
});
const learning = resolveLearning();
const candidate = {
  part: 0,
  start: 0,
  end: 1,
  text: '花',
  word: 'flower',
  lemma: 'flower',
  meaning: '花',
  sense: 'bloom',
  type: 'word',
};
it('limits learning context to one original sentence across inline fragments', async () => {
  const parts = ['别的内容。我们看到', '花园。还有其他内容。'];
  const learn = async () => ({ parts, candidates: [{ ...candidate, part: 1 }], total: 5 });
  const { reader, words } = paragraph(
    async () => '',
    ['Other content. We saw ', 'a garden. More text.'],
    false,
    (r) => r.configure('plain', learning, learn),
  );
  await vi.waitFor(() => expect(words).toHaveLength(1));
  expect(wordData.get(words[0])?.sentence).toBe('We saw a garden.');
  reader.stop();
});
it('shows a rare strict match in a long sentence even at low density', async () => {
  const text = '花园里那些艳丽的植物，在盛夏的阳光下显得格外生机勃勃。';
  const learn = async () => ({ parts: [text], candidates: [candidate], total: 1 });
  const { reader, visible } = paragraph(
    async () => '',
    [text],
    false,
    (r) => r.configure('plain', { ...learning, strategy: 'strict', density: 5 }, learn),
  );
  await vi.waitFor(() => expect(visible()[0]).toContain('flower'));
  reader.configure('plain', { ...learning, strategy: 'strict', density: 0 }, learn);
  expect(visible()).toEqual([text]);
  reader.stop();
});
it('corrects first-use gloss after a late paragraph without changing an unrelated sense', async () => {
  const pending = new Map<string, (output: Learned) => void>();
  const learn = ([text]: string[]) => new Promise<Learned>((finish) => pending.set(text, finish));
  const { reader, visible } = paragraph(
    async () => '',
    ['a', 'b', 'c'],
    true,
    (r) => r.configure('plain', learning, learn),
  );
  const result = { parts: ['花园'], candidates: [candidate], total: 5 };
  pending.get('b')!(result);
  pending.get('c')!({ ...result, candidates: [{ ...candidate, sense: 'spend' }] });
  await vi.waitFor(() => expect(visible()).toEqual(['a', 'flower（花）园', 'flower（花）园']));
  pending.get('a')!(result);
  await vi.waitFor(() => expect(visible()).toEqual(['flower（花）园', 'flower园', 'flower（花）园']));
  reader.stop();
});
it('ignores late learning after opt-out and shares eight slots with ordinary fallback', async () => {
  const learn = vi.fn(async () => ({ parts: ['花园'], candidates: [candidate], total: 5 }));
  const { reader, visible } = paragraph(
    async () => '译文',
    Array(11).fill('flower'),
    true,
    (r) => r.configure('plain', learning, learn),
  );
  expect(learn).toHaveBeenCalledTimes(8);
  reader.configure('plain');
  await vi.waitFor(() => expect(visible()).toEqual(Array(11).fill('译文')));
  expect(learn).toHaveBeenCalledTimes(8);
  reader.stop();
});
it('retains the translated fragments of a multilingual block when learning is turned off', async () => {
  const request = vi.fn(async () => 'unexpected');
  const learn = async () => ({ parts: ['花园', '中文'], candidates: [], total: 0 });
  const { reader, visible } = paragraph(request, ['A garden', '中文'], false, (r) =>
    r.configure('plain', learning, learn),
  );
  await vi.waitFor(() => expect(visible()).toEqual(['花园', '中文']));
  reader.configure('plain');
  expect(visible()).toEqual(['花园', '中文']);
  expect(request).not.toHaveBeenCalled();
  reader.stop();
});
it('resumes normal translation after a learning quota error and opt-out', async () => {
  const learn = vi.fn(async () => {
    throw Error('quota');
  });
  const { reader, visible } = paragraph(
    async () => '花园',
    undefined,
    false,
    (r) => r.configure('plain', learning, learn),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  reader.configure('plain');
  await vi.waitFor(() => expect(visible()).toEqual(['花园']));
  expect(learn).toHaveBeenCalledTimes(1);
  reader.stop();
});
it('does not lose the ordinary translation when learning responses fail validation', async () => {
  vi.useFakeTimers();
  const translate = vi.fn(async () => '花园');
  const learn = vi.fn(async () => ({ parts: [], candidates: [], total: 0 }));
  const { reader, visible } = paragraph(translate, undefined, false, (r) =>
    r.configure('plain', learning, learn),
  );
  await vi.runAllTimersAsync();
  expect(visible()).toEqual(['花园']);
  expect(learn).toHaveBeenCalledTimes(3);
  expect(translate).toHaveBeenCalledTimes(1);
  reader.stop();
});
it('measures the source share against ten original words, even with just three candidates', async () => {
  const source = 'Curious readers often notice small details and discover new ideas.';
  const base = '好奇的读者常常注意到细微的细节，并发现新的想法。';
  const candidates = [['notice', '注意到'], ['details', '细节'], ['discover', '发现']].map(([word, text]) => ({
    ...candidate, word, text, lemma: word, start: base.indexOf(text), end: base.indexOf(text) + text.length,
  }));
  const learn = vi.fn(async () => ({ parts: [base], candidates, total: candidates.length }));
  const { reader, visible } = paragraph(async () => base, [source], false, (r) =>
    r.configure('plain', learning, learn));
  const count = () => visible()[0].match(/[A-Za-z]+/g)?.length ?? 0;
  await vi.waitFor(() => expect(count()).toBe(2));
  reader.configure('plain', { ...learning, density: 80 }, learn);
  expect(count()).toBe(8);
  reader.configure('plain', { ...learning, density: 100, form: 'both' }, learn);
  expect(visible()).toEqual([source]);
  reader.configure('plain', { ...learning, density: 0 }, learn);
  expect(visible()).toEqual([base]);
  reader.configure('plain', learning, learn);
  expect(count()).toBe(2);
  expect(learn).toHaveBeenCalledTimes(1);
  reader.stop();
});

it('counts a two-word phrase as two original words and keeps its spelling', async () => {
  const base = '我们每天查单词。';
  const phrase = { ...candidate, word: 'look up', text: '查', start: 4, end: 5 };
  const learn = async () => ({ parts: [base], candidates: [phrase], total: 1 });
  const { reader, visible } = paragraph(async () => base, ['We LOOK UP words daily.'], false, r =>
    r.configure('plain', { ...learning, density: 40 }, learn));
  await vi.waitFor(() => expect(visible()).toEqual(['我们每天LOOK UP（查）单词。']));
  reader.stop();
});

it('starts at 100% without requests and ignores late results after switching back to original', async () => {
  const original = { ...learning, density: 100 };
  const request = vi.fn(async () => '花园');
  const learn = vi.fn(async () => ({ parts: ['花园'], candidates: [], total: 0 }));
  const { reader, visible } = paragraph(request, undefined, false, r => r.configure('plain', original, learn));
  expect(request).not.toHaveBeenCalled();
  expect(learn).not.toHaveBeenCalled();
  reader.configure('plain', { ...learning, density: 0 }, learn);
  await vi.waitFor(() => expect(visible()).toEqual(['花园']));
  expect(learn).not.toHaveBeenCalled();
  reader.configure('plain', learning, learn);
  expect(learn).toHaveBeenCalledTimes(1);
  reader.configure('plain', original, learn);
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(visible()).toEqual(['A garden']);
  reader.stop();
});

it('adjusts density locally, skips misaligned candidates and restores the plain base', async () => {
  const chars = [...'花鸟草树叶水风雨云山'];
  const candidates = chars.map((text, i) => ({
    ...candidate,
    text,
    start: i,
    end: i + 1,
    word: 'w' + i,
    lemma: 'w' + i,
  }));
  const learn = vi.fn(async () => ({
    parts: [chars.join('')],
    candidates: [{ ...candidate, start: -2 }, ...candidates],
    total: 10,
  }));
  const { reader, visible } = paragraph(
    async () => 'unexpected',
    undefined,
    false,
    (r) => r.configure('plain', learning, learn),
  );
  await vi.waitFor(() => expect(visible()).toEqual(['w0（花）w1（鸟）草树叶水风雨云山']));
  reader.configure('plain', { ...learning, density: 0 }, learn);
  expect(visible()).toEqual([chars.join('')]);
  reader.configure('plain', { ...learning, density: 100, style: 'background' }, learn);
  expect(visible()).toEqual(['A garden']);
  reader.configure('plain', { ...learning, density: 10 }, learn);
  expect(visible()).toEqual(['w0（花）鸟草树叶水风雨云山']);
  expect(reader.withoutTranslations(visible)).toEqual(['A garden']);
  reader.configure('plain');
  expect(visible()).toEqual([chars.join('')]);
  expect(learn).toHaveBeenCalledTimes(1);
  reader.stop();
  expect(visible()).toEqual(['A garden']);
});
it('uses the original as the learning base for a target-language paragraph', async () => {
  const request = vi.fn(async () => 'unexpected');
  const learn = vi.fn(async (parts: string[], _base?: string[]) => ({ parts, candidates: [], total: 0 }));
  const { reader } = paragraph(request, ['中文'], false, (r) => r.configure('plain', learning, learn));
  await vi.waitFor(() => expect(learn).toHaveBeenCalledWith(['中文'], ['中文']));
  expect(request).not.toHaveBeenCalled();
  reader.stop();
});
it('does not send offscreen work when translation is billed on demand', async () => {
  const request = vi.fn(async (s: string) => s.toUpperCase());
  const { reader } = paragraph(request, ['below', 'visible'], true, undefined, false, true);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  expect(request.mock.calls[0][0]).toBe('visible');
  reader.stop();
});

it('allows offscreen free translation in bilingual mode when paid learning is on demand', async () => {
  const request = vi.fn(async (s: string) => s.toUpperCase());
  const { reader } = paragraph(request, ['below', 'visible'], true, r =>
    r.configure('plain', learning, async () => ({ parts: ['中文'], candidates: [], total: 0 })),
    false, 'learning');
  reader.show('both');
  await vi.waitFor(() => expect(request.mock.calls.map(([text]) => text)).toContain('below'));
  reader.stop();
});

it('finishes loaded text without scrolling or waiting for intersection notifications', async () => {
  const request = vi.fn(async (s: string) => s.toUpperCase());
  const { reader, nodes } = paragraph(request, ['below', 'visible'], true, undefined, false);
  await vi.waitFor(() => expect(nodes.map(n => n.data)).toEqual(['BELOW', 'VISIBLE']));
  expect(request.mock.calls.map(([s]) => s)).toEqual(['visible', 'below']);
  reader.stop();
});

it('starts eight visible blocks before prefetch and renders out of order', async () => {
  const jobs = new Map<string, (s: string) => void>();
  const visible = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  const { reader, nodes } = paragraph(
    (s) => new Promise((resolve) => jobs.set(s, resolve)),
    ['below', ...visible],
    true,
  );
  expect([...jobs.keys()]).toEqual(visible);
  jobs.get('three')!('三');
  await vi.waitFor(() => expect(jobs.has('below')).toBe(true));
  expect(nodes[3].data).toBe('三');
  reader.stop();
});
it('splits a merged response into parallel batches and keeps inline text in order', async () => {
  const request = vi.fn(async (s: string) => {
    if (s === 'one\ntwo\nthree\nfour') return 'merged';
    return s.toUpperCase();
  });
  const { reader, nodes } = paragraph(request, ['one', 'two', 'three', 'four']);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  expect(request.mock.calls.map(([s]) => s)).toEqual(['one\ntwo\nthree\nfour', 'one\ntwo', 'three\nfour']);
  await vi.waitFor(() => expect(nodes.map((n) => n.data)).toEqual(['ONE', 'TWO', 'THREE', 'FOUR']));
  reader.stop();
});
it('bounds fallback concurrency and restores inline nodes when even small batches merge', async () => {
  let active = 0;
  let peak = 0;
  const parts = Array.from({ length: 40 }, (_, i) => 'item' + i);
  const { reader, nodes } = paragraph(async (text) => {
    peak = Math.max(++active, peak);
    await Promise.resolve();
    active--;
    return text.includes('\n') ? 'merged' : text.toUpperCase();
  }, parts);
  await vi.waitFor(() => expect(nodes.map((n) => n.data)).toEqual(parts.map((s) => s.toUpperCase())));
  expect(peak).toBe(8);
  reader.stop();
  expect(nodes.map((n) => n.data)).toEqual(parts);
});
it('only retries the empty fallback result, at most twice', async () => {
  vi.useFakeTimers();
  const request = vi.fn(async (s: string) => (s === 'two' ? ' ' : 'merged'));
  const { reader, node } = paragraph(request, ['one', 'two']);
  await vi.runAllTimersAsync();
  expect(request.mock.calls.map(([text]) => text)).toEqual(['one\ntwo', 'one', 'two', 'two', 'two']);
  expect(node.data).toBe('one');
  reader.stop();
});
it('shows the source for a snapshot and preserves later site edits', async () => {
  const { reader, node } = paragraph(async () => 'Translation');
  await vi.waitFor(() => expect(node.data).toBe('Translation'));
  expect(reader.withoutTranslations(() => node.data)).toBe('A garden');
  node.data = 'New page text';
  reader.stop();
  expect(node.data).toBe('New page text');
});
it('retries twice, and retry only touches failures', async () => {
  vi.useFakeTimers();
  const request = vi.fn().mockRejectedValue(Error());
  const { reader, node } = paragraph(request);
  await vi.runAllTimersAsync();
  expect(request).toHaveBeenCalledTimes(3);
  request.mockResolvedValue('Translation');
  reader.retry();
  await vi.runAllTimersAsync();
  expect(node.data).toBe('Translation');
  reader.retry();
  expect(request).toHaveBeenCalledTimes(4);
  reader.stop();
});
it('discards a response after stop', async () => {
  const { reader, node } = paragraph(async () => 'Late');
  reader.stop();
  await Promise.resolve();
  expect(node.data).toBe('A garden');
});
it('does not repeat identical text in bilingual mode', async () => {
  const request = vi.fn(async () => 'A garden');
  const { reader } = paragraph(request);
  await Promise.resolve();
  await Promise.resolve();
  expect(() => reader.show('both')).not.toThrow();
  reader.stop();
});

it('sorts out-of-order native-page word candidates so markWords never duplicates text', async () => {
  const { reader, words, visible } = paragraph(
    async () => 'unused',
    ['甲乙丙丁戊己庚辛'],
    false,
    (r) =>
      r.configure('plain', { ...learning, density: 80, form: 'direct' }, async () => ({
        parts: ['甲乙丙丁戊己庚辛'],
        candidates: [
          { part: 0, text: '己庚', word: 'later', lemma: 'later', meaning: '后', sense: '后', type: 'word', start: 5, end: 7 },
          { part: 0, text: '甲乙', word: 'first', lemma: 'first', meaning: '前', sense: '前', type: 'word', start: 0, end: 2 },
        ],
        total: 8,
      })),
  );
  await vi.waitFor(() => expect(words.length).toBe(2));
  expect(visible()[0]).toBe('first（甲乙）丙丁戊later（己庚）辛');
  reader.stop();
});

it('recovers cleanly without negative extra concurrency when running exceeds maxConcurrent', async () => {
  vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 });
  vi.stubGlobal('innerHeight', 800);
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });
  const blocks = Array.from({ length: 12 }, (_, i) => `p${i}`);
  const roots = blocks.map(() => {
    const r: Record<string, unknown> = {
      getBoundingClientRect: () => ({ top: 10, bottom: 30 }),
      isConnected: true,
      contains: () => true,
    };
    r.closest = (s: string) => (s.startsWith('p,') ? r : null);
    return r;
  });
  const textNodes = blocks.flatMap((b, i) => [
    { data: `${b}-1`, parentElement: roots[i], after() {} },
    { data: `${b}-2`, parentElement: roots[i], after() {} },
  ]);
  let idx = 0;
  vi.stubGlobal('document', {
    body: {},
    createTreeWalker: () => ({ nextNode: () => textNodes[idx++] ?? null }),
    createElement: () => ({ style: {}, dataset: {}, append() {}, remove() {} }),
  });
  let mergedOnce = false;
  const q2 = new TranslationQueue('google', async (texts) => texts.map((t) => t.toUpperCase()));
  const r2 = new Reader(
    'zh-CN',
    true,
    async (text, valid) => {
      if (text === 'p0-1\np0-2' && !mergedOnce) {
        mergedOnce = true;
        return 'merged';
      }
      return q2.translate(text, valid);
    },
    () => {},
    q2,
  );
  r2.show('only');
  await vi.waitFor(() => expect(textNodes[0].data).toBe('P0-1'));
  await vi.waitFor(() => expect(textNodes[1].data).toBe('P0-2'));
  r2.stop();
});

it('unblocks TranslationQueue when resetFailure runs and clears error on resume', async () => {
  vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 });
  vi.stubGlobal('innerHeight', 800);
  let failOnce = true;
  const q = new TranslationQueue('microsoft', async (texts) => {
    if (failOnce) {
      failOnce = false;
      throw Error('quota');
    }
    return texts.map((t) => '译' + t);
  });
  const reports: Array<{ paused: boolean; error?: string; done: number }> = [];
  const root: Record<string, unknown> = {
    getBoundingClientRect: () => ({ top: 10, bottom: 30 }),
    isConnected: true,
    contains: () => true,
  };
  root.closest = (s: string) => (s.startsWith('p,') ? root : null);
  const node = { data: 'Hello world', parentElement: root, after() {} };
  let returned = false;
  vi.stubGlobal('document', {
    body: {},
    createTreeWalker: () => ({ nextNode: () => (returned ? null : ((returned = true), node)) }),
    createElement: () => ({ style: {}, dataset: {}, append() {}, remove() {} }),
  });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });
  const r = new Reader('zh-CN', true, (text, valid) => q.translate(text, valid), (p) => reports.push(p), q);
  r.show('only');
  await vi.waitFor(() => expect(reports.at(-1)?.error).toBe('quota'));
  expect(reports.at(-1)?.paused).toBe(true);
  r.pause(false);
  await vi.waitFor(() => expect(node.data).toBe('译Hello world'));
  expect(reports.at(-1)?.error).toBeUndefined();
  expect(reports.at(-1)?.paused).toBe(false);
  r.stop();
});

it('dispatches zero requests when started initially paused', async () => {
  vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 });
  vi.stubGlobal('innerHeight', 800);
  const request = vi.fn(async () => '译文');
  const root: Record<string, unknown> = {
    getBoundingClientRect: () => ({ top: 10, bottom: 30 }),
    isConnected: true,
    contains: () => true,
  };
  root.closest = (s: string) => (s.startsWith('p,') ? root : null);
  const node = { data: 'Hello paused', parentElement: root, after() {} };
  let returned = false;
  vi.stubGlobal('document', {
    body: {},
    createTreeWalker: () => ({ nextNode: () => (returned ? null : ((returned = true), node)) }),
    createElement: () => ({ style: {}, dataset: {}, append() {}, remove() {} }),
  });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });
  const reports: Array<{ paused: boolean }> = [];
  const r = new Reader('zh-CN', true, request, (p) => reports.push(p));
  r.show('only', true);
  await Promise.resolve();
  expect(request).not.toHaveBeenCalled();
  expect(reports.at(-1)?.paused).toBe(true);
  r.stop();
});

it('applies mixed learning text on first reconcile even when repeat once suppresses all markers in later paragraph', async () => {
  const { reader, visible } = paragraph(
    async () => 'unused',
    ['Read details carefully', 'Check details again'],
    true,
    (r) =>
      r.configure('plain', { ...learning, density: 80, repeat: 'once' }, async (sources) => ({
        parts: sources.map((s) => (s.startsWith('Read') ? '仔细阅读细节' : '再次检查细节')),
        candidates: [{ part: 0, text: '细节', word: 'details', lemma: 'detail', meaning: '细节', sense: '细节', type: 'word', start: 4, end: 6 }],
        total: 3,
      })),
  );
  await vi.waitFor(() => expect(visible()[1]).toContain('Check'));
  expect(visible()[1]).not.toBe('再次检查细节');
  reader.stop();
});
