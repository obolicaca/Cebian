import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { resolveBall } from '@/lib/page-actions/ball';
import { ask } from './model';
import { learn, explain } from './learning';
import { purge, translate } from './translate';

vi.mock('./model', () => ({ ask: vi.fn() }));
const id = { provider: 'custom:demo', modelId: 'test' };
const b = resolveBall({ service: 'model', translationModel: id });
const input = { sources: ['Notice small details.'], target: 'zh-CN', learning: b.learning };
const word = { text: '细节', word: 'details', lemma: 'detail', meaning: '细节', type: 'word' };
const output = JSON.stringify([
  { id: 0, text: '注意小细节。', words: [word, word, { ...word, text: '其他' }] },
]);
describe('web vocabulary requests', () => {
  it.each([
    ['ko', '세부 사항'], ['fr', 'détails'], ['de', 'Einzelheiten'], ['es', 'detalles'],
    ['it', 'dettagli'], ['pt', 'pormenores'], ['ru', 'детали'],
  ])('keeps %s vocabulary and resets incompatible exam preferences', async (lang, term) => {
    const opts = resolveBall({ learning: { ...b.learning, lang, strategy: 'strict', main: 'CET4', level: 'B1' } }).learning;
    expect(opts).toMatchObject({ lang, strategy: 'smart', level: 'B1' });
    vi.mocked(ask).mockResolvedValueOnce(output.replaceAll('"details"', JSON.stringify(term)));
    const result = await learn(b, { ...input, learning: opts }, false, 'page');
    expect(result.candidates[0].word).toBe(term);
  });
  it('never displays a translated gloss as the English lemma', async () => {
    vi.mocked(ask).mockResolvedValueOnce(output.replaceAll('"lemma":"detail"', '"lemma":"细节"'));
    const result = await learn(b, input, false, 'page');
    expect(result.candidates[0].lemma).toBe('details');
  });
  it('reuses an in-flight ordinary translation as the immutable draft', async () => {
    let finish!: (s: string) => void;
    vi.mocked(ask).mockReturnValueOnce(
      new Promise<string>((r) => {
        finish = r;
      }),
    );
    const ordinary = translate(b, input.sources[0], input.target, false, 'page');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    const mixed = learn(b, input, false, 'page');
    await new Promise((r) => setTimeout(r, 20));
    finish('关注细节。');
    expect(await ordinary).toBe('关注细节。');
    expect((await mixed).parts).toEqual(['关注细节。']);
  });
  it('does not let a late result refill ordinary or learning caches after purge', async () => {
    let finish!: (s: string) => void;
    vi.mocked(ask).mockReturnValueOnce(
      new Promise<string>((r) => {
        finish = r;
      }),
    );
    const late = learn(b, input, false, 'page');
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await purge();
    finish(output);
    await late;
    await learn(b, input, false, 'page');
    expect(ask).toHaveBeenCalledTimes(2);
    expect(JSON.parse(vi.mocked(ask).mock.calls[1][2]).segments[0].translation).toBeUndefined();
  });
  it('keeps page and sensitive data out of persistent caches, rejects misaligned responses', async () => {
    const local = { ...b, cache: 'local' as const };
    await learn(local, input, true, 'private');
    await learn({ ...b, cache: 'page' }, input, false, 'a');
    vi.mocked(ask).mockResolvedValueOnce('[{"id":3,"text":"wrong"}]');
    await expect(learn(local, input, false, 'another')).rejects.toThrow('failed');
    await learn(local, input, false, 'another');
    expect(ask).toHaveBeenCalledTimes(4);
  });
  it('requests details only from the chosen AI with the word and sentence', async () => {
    vi.mocked(ask).mockRejectedValueOnce(Error('quota'));
    const data = { ...input, word: 'details', sentence: input.sources[0] };
    await expect(explain(b, data)).rejects.toThrow('quota');
    expect(ask).toHaveBeenCalledWith(
      id,
      expect.any(String),
      JSON.stringify({ word: data.word, sentence: data.sentence }),
      expect.anything(),
    );
  });
  it('drops the current language’s strict grades for a temporary language override', async () => {
    const strict = { ...b, learning: { ...b.learning, strategy: 'strict' as const, main: 'CET4' } };
    const req = { ...input, learning: { ...b.learning, lang: 'ja' } };
    vi.mocked(ask).mockResolvedValue(
      JSON.stringify([{ id: 0, text: '注意小细节。', words: [{ ...word, word: '詳細', lemma: '詳細' }] }]),
    );
    expect((await learn(strict, req, true, 'tab')).candidates).toHaveLength(1);
  });
  it('locates repeated substrings by occurrence, dropping ambiguous or overlapping words', async () => {
    const base = ['细节和细节'];
    vi.mocked(ask).mockResolvedValue(
      JSON.stringify([
        {
          id: 0,
          text: 'rewrite',
          words: [word, { ...word, occurrence: 2 }, { ...word, text: '和细节', word: 'and detail' }],
        },
      ]),
    );
    const result = await learn(b, { ...input, base }, false, 'c');
    expect(result.parts).toEqual(base);
    expect(result.candidates).toEqual([expect.objectContaining({ start: 3, end: 5, word: 'details' })]);
  });
  it('merges equal requests, maps exact non-overlapping text, and reuses the ordinary translation', async () => {
    const [first, second] = await Promise.all([learn(b, input, false, 'a'), learn(b, input, false, 'b')]);
    expect(first).toEqual(second);
    expect(first.parts).toEqual(['注意小细节。']);
    expect(first.candidates).toEqual([expect.objectContaining({ ...word, part: 0, start: 3, end: 5 })]);
    expect(await translate(b, input.sources[0], input.target, false, 'a')).toBe('注意小细节。');
    await learn(b, input, false, 'a');
    expect(ask).toHaveBeenCalledTimes(1);
    await purge();
    await learn(b, input, false, 'a');
    expect(ask).toHaveBeenCalledTimes(2);
  });
  beforeEach(() => {
    fakeBrowser.reset();
    vi.stubGlobal('chrome', fakeBrowser);
    vi.mocked(ask).mockReset().mockResolvedValue(output);
  });

  it('denies non-AI fallback and ignores untrusted model permission fields', async () => {
    const forged = {
      ...input,
      learning: { ...b.learning, authorized: true, model: 'model' as const, independent: id },
    };
    await expect(learn({ ...b, service: 'google' }, forged, false, 'doc')).rejects.toThrow('unsupported');
    const disabled = { ...b, learning: { ...forged.learning, authorized: false } };
    await expect(
      explain(disabled, { ...forged, word: 'details', sentence: input.sources[0] }),
    ).rejects.toThrow('unsupported');
    expect(ask).not.toHaveBeenCalled();
  });
});
