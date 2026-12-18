import { wordStyle, type Candidate, type Learned, type Learning } from './learning';

export const wordData = new WeakMap<HTMLElement, Candidate & { sentence: string }>();
export type Mark = { candidate: Candidate; gloss: boolean };

// Reject invalid UTF-16 boundaries rather than splitting surrogate pairs.
const boundary = (text: string, at: number) =>
  Number.isInteger(at) &&
  at >= 0 &&
  at <= text.length &&
  !(at > 0 && /[\uD800-\uDBFF]/.test(text[at - 1]) && /[\uDC00-\uDFFF]/.test(text[at]));

const tokenizer = new Intl.Segmenter(undefined, { granularity: 'word' });
const tokens = (line: string) => Array.from(tokenizer.segment(line)).filter((s) => s.isWordLike);
type Pair = {
  from: number;
  to: number;
  start: number;
  end: number;
  weight: number;
  candidate?: Candidate;
};

// Prefer complete vocabulary matches. Untranslated context can also be retained
// between anchors, but only if the two languages keep these spans in order.
function align(source: string, text: string, words: Candidate[]) {
  const units = tokens(source);
  const starts = new Map(units.map((w, i) => [w.index, i]));
  const ends = new Map(units.map((w, i) => [w.index + w.segment.length, i + 1]));
  const pairs: Pair[] = [];
  const folded = source.toLowerCase();
  for (const candidate of words) {
    const needle = candidate.word.toLowerCase();
    for (let from = folded.indexOf(needle); from >= 0; from = folded.indexOf(needle, from + 1)) {
      const to = from + needle.length;
      const i = starts.get(from), j = ends.get(to);
      if (i == null || j == null || pairs.some(p => p.from < to && p.to > from)) continue;
      pairs.push({ from, to, start: candidate.start, end: candidate.end, candidate, weight: j - i });
      break;
    }
  }
  const ordered = [...pairs].sort((a, b) => a.from - b.from);
  if (ordered.every((p, i) => !i || ordered[i - 1].end <= p.start)) {
    let from = 0, start = 0;
    for (const p of [...ordered, { from: source.length, to: source.length, start: text.length, end: text.length }]) {
      const gap = tokens(source.slice(from, p.from));
      const translated = tokens(text.slice(start, p.start));
      if (gap.length && translated.length) {
        const last = gap[gap.length - 1], tail = translated[translated.length - 1];
        pairs.push({
          from: from + gap[0].index, to: from + last.index + last.segment.length,
          start: start + translated[0].index, end: start + tail.index + tail.segment.length,
          weight: gap.length,
        });
      }
      from = p.to;
      start = p.end;
    }
  }
  return { pairs, total: units.length };
}

// Find the nearest attainable count without breaking phrases or slicing a translation.
function closest(pairs: Pair[], goal: number) {
  const paths = new Map<number, Pair>();
  let best = 0;
  for (const pair of pairs) {
    if (best === goal) break;
    for (const count of [0, ...paths.keys()]) {
      const next = count + pair.weight;
      if (count >= goal || paths.has(next)) continue;
      paths.set(next, pair);
      if (Math.abs(next - goal) < Math.abs(best - goal)) best = next;
      if (best === goal) break;
    }
  }
  const picked = new Set<Pair>();
  while (best) {
    const p = paths.get(best)!;
    picked.add(p);
    best -= p.weight;
  }
  return picked;
}

function mix(source: string, text: string, words: Candidate[], opts: Learning) {
  const { pairs, total } = align(source, text, words);
  // When reading in the page's own language, the model supplies new foreign
  // vocabulary, so there are no original foreign tokens to align.
  if (!pairs.some(p => p.candidate) && words.length) {
    const limit = Math.round(words.length * opts.density / 100);
    return { text, words: words.slice(0, Math.max(1, limit)).sort((a, b) => a.start - b.start) };
  }
  const count = Math.round(total * opts.density / 100);
  const inverse = count > total / 2;
  const ranked = inverse ? [...pairs.filter(p => !p.candidate), ...pairs.filter(p => p.candidate).reverse()] : pairs;
  const picked = closest(ranked, inverse ? total - count : count);
  const base = inverse ? source : text;
  const result: Candidate[] = [];
  let offset = 0, line = '';
  for (const p of pairs.sort((a, b) => inverse ? a.from - b.from : a.start - b.start)) {
    const original = picked.has(p) !== inverse;
    const start = inverse ? p.from : p.start;
    const end = inverse ? p.to : p.end;
    line += base.slice(offset, start);
    const term = source.slice(p.from, p.to);
    const gloss = text.slice(p.start, p.end);
    if (original && p.candidate) {
      result.push({ ...p.candidate, word: term, start: line.length, end: line.length + gloss.length });
      line += gloss;
    } else line += original ? term : gloss;
    offset = end;
  }
  return { text: line + base.slice(offset), words: result };
}

export function selectWords(result: Learned, base: string[], eligible: boolean[], opts: Learning, sources: string[]) {
  const selected: Candidate[] = [];
  if (!opts.density) return base.map(text => ({ text, words: selected }));
  for (const c of result.candidates) {
    const text = base[c.part];
    if (
      !Number.isInteger(c.part) ||
      !text ||
      !eligible[c.part] ||
      !opts.types.includes(c.type) ||
      !boundary(text, c.start) ||
      !boundary(text, c.end) ||
      c.start >= c.end ||
      text.slice(c.start, c.end) !== c.text ||
      !c.word.trim() ||
      !c.meaning.trim() ||
      selected.some((prev) => prev.part === c.part && prev.start < c.end && prev.end > c.start)
    )
      continue;
    selected.push(c);
  }
  return base.map((text, i) => eligible[i]
    ? mix(sources[i].trim(), text, selected.filter(c => c.part === i), opts)
    : { text, words: [] as Candidate[] });
}

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
function originalSentence(sources: string[], text: string, c: Candidate) {
  const source = sources[c.part];
  const prefix = sources.slice(0, c.part).join('').length;
  const from = [...sentences.segment(source)];
  const to = [...sentences.segment(text)];
  const index = to.findIndex((s) => s.index + s.segment.length > c.start);
  const exact = source.indexOf(c.word);
  // Prefer a unique source match, otherwise align the two fragments by sentence.
  const offset =
    source.trim() === text
      ? source.indexOf(text) + c.start
      : exact >= 0 && exact === source.lastIndexOf(c.word)
        ? exact
        : (from[Math.min(Math.max(index, 0), from.length - 1)]?.index ?? 0);
  const segment = sentences.segment(sources.join('')).containing(prefix + offset);
  return segment?.segment.trim() || c.text;
}

export function markWords(text: string, source: string, sources: string[], marks: Mark[], opts: Learning) {
  const wrapper = document.createElement('span');
  wrapper.dataset.cebianTranslation = '';
  let offset = 0;
  wrapper.append(source.slice(0, source.length - source.trimStart().length));
  for (const { candidate: c, gloss } of marks) {
    const word = document.createElement('span');
    word.dataset.cebianWord = '';
    word.tabIndex = 0;
    word.setAttribute('role', 'button');
    word.lang = opts.lang;
    word.style.cursor = 'pointer';
    const term = document.createElement('span');
    Object.assign(term.style, wordStyle(opts));
    term.textContent = c.word;
    if (opts.form === 'reverse') word.append(c.text + '（', term, '）');
    else {
      word.append(term);
      if (gloss || opts.form === 'both') {
        const note = document.createElement('span');
        note.style.opacity = '0.65';
        note.style.fontSize = '0.9em';
        note.textContent = '（' + c.text + '）';
        word.append(note);
      }
    }
    wordData.set(word, { ...c, sentence: originalSentence(sources, text, c) });
    const before = text.slice(offset, c.start);
    if (!before && /[a-z0-9]$/i.test(wrapper.lastChild?.textContent ?? '') && /^[a-z0-9]/i.test(c.word))
      wrapper.append(' ');
    wrapper.append(before, word);
    offset = c.end;
  }
  wrapper.append(text.slice(offset), source.slice(source.trimEnd().length));
  return wrapper;
}
