import words from './learning-words.json';
import type { Candidate, Learning, Learned } from '@/lib/page-actions/learning';

// Small local sets are intentionally limited, not official exam dictionaries.
const vocabulary: Record<string, string> = words;
export function preferredWords(o: Learning) {
  return o.strategy === 'smart' ? [] : [o.main, ...o.extra].flatMap((k) => vocabulary[k]?.split(' ') ?? []);
}
const safe = (s: unknown, max = 160) =>
  typeof s === 'string' && s.trim() && s.length <= max && !/[<>\u0000-\u001f]/.test(s) ? s.trim() : '';
export function decode(raw: string, length: number, base: string[] | undefined, o: Learning): Learned {
  const rows = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/gi, ''));
  if (!Array.isArray(rows) || rows.length !== length) throw Error('failed');
  const parts: string[] = [],
    candidates: Candidate[] = [];
  const preferred = new Set(preferredWords(o));
  const validTerm = (term: string) => {
    if (o.lang === 'zh') return /\p{Script=Han}/u.test(term);
    if (o.lang === 'ar') return /\p{Script=Arabic}/u.test(term);
    if (o.lang === 'th') return /\p{Script=Thai}/u.test(term);
    if (o.lang === 'ja') return /[ぁ-ヿ\p{Script=Han}]/u.test(term);
    if (o.lang === 'ko') return /\p{Script=Hangul}/u.test(term);
    if (o.lang === 'ru') return /^[\p{Script=Cyrillic}][\p{Script=Cyrillic}\p{M}’' -]*$/u.test(term);
    return /^\p{Script=Latin}[\p{Script=Latin}\p{M}'’ -]*$/u.test(term);
  };
  for (const [part, row] of rows.entries()) {
    if (row?.id !== part) throw Error('failed');
    const line = base?.[part] ?? row.text;
    if (typeof line !== 'string' || !line.trim() || /[\r\n]/.test(line)) throw Error('failed');
    parts.push(line);
    if (!Array.isArray(row.words)) continue;
    const occupied = new Set<number>();
    for (const w of row.words.slice(0, 64)) {
      const text = safe(w?.text),
        word = safe(w?.word),
        root = safe(w?.lemma),
        lemma = validTerm(root) ? root : word,
        meaning = safe(w?.meaning) || text;
      if (
        !text ||
        !word ||
        word === text ||
        !o.types.includes(w.type) ||
        !/[\p{L}]/u.test(word) ||
        (o.lang === 'en' && /^(?:an?|the|and|or|of|is|to|in|on|it|are)$/i.test(word)) ||
        !validTerm(word)
      )
        continue;
      if (o.strategy === 'strict' && !preferred.has(lemma.toLowerCase())) continue;
      const occurrence = w.occurrence ?? 1;
      if (!Number.isInteger(occurrence) || occurrence < 1 || occurrence > 64) continue;
      let start = line.indexOf(text);
      for (let i = 1; i < occurrence && start >= 0; i++) start = line.indexOf(text, start + text.length);
      const end = start + text.length;
      if (
        start < 0 ||
        (w.occurrence == null && line.indexOf(text, start + 1) !== -1) ||
        /[\uDC00-\uDFFF]/.test(line.charAt(start) + line.charAt(end)) ||
        Array.from({ length: text.length }, (_, i) => start + i).some((i) => occupied.has(i))
      )
        continue;
      for (let i = start; i < end; i++) occupied.add(i);
      candidates.push({
        part,
        start,
        end,
        text,
        word,
        lemma,
        meaning,
        sense: safe(w.sense) || meaning,
        type: w.type,
        ipa: safe(w.ipa) || undefined,
        pos: safe(w.pos) || undefined,
      });
    }
  }
  if (o.strategy === 'prefer')
    candidates.sort(
      (a, b) => Number(preferred.has(b.lemma.toLowerCase())) - Number(preferred.has(a.lemma.toLowerCase())),
    );
  return { parts, candidates, total: candidates.length };
}
