import { describe, expect, it } from 'vitest';
import { resolveBall, visibleActions, removeBallAction } from './ball';
import { translationStyles } from './translation-style';

describe('floating shortcuts', () => {
  it('keeps bilingual ink independent and restores the theme for invalid or missing colors', () => {
    const ball = resolveBall({ translationColor: '#268bbb', translationStyle: 'solidBox' });
    expect(ball.learning.color).toBe('');
    expect(translationStyles(ball.translationColor).solidBox.border).toBe('1px solid #268bbb');
    expect(resolveBall({ translationColor: 'red;display:none' }).translationColor).toBe('');
    expect(resolveBall().translationColor).toBe('');
    expect(translationStyles().dashedBox.border).toContain('#ea580c');
    expect(translationStyles('#268bbb').wave.textDecoration).toContain('#268bbb');
    expect(translationStyles('#268bbb').background.backgroundColor).toContain('#268bbb');
  });
  it.each([[0,0],[73,73],[100,100],[105,100],[-4,0]])('bounds density %i at %i', (density, expected) => {
    expect(resolveBall({ learning: { ...resolveBall().learning, density } }).learning.density).toBe(expected);
  });
  it('follows the source without applying a previous language’s strict word list', () => {
    const learning = { ...resolveBall().learning, strategy: 'strict' as const, main: 'CET4', density: 35 };
    expect(resolveBall({ sourceLanguage: 'ja', learning }).learning).toMatchObject({
      lang: 'ja', strategy: 'smart', main: 'auto', density: 35,
    });
    expect(resolveBall({ sourceLanguage: 'en', learning }).learning).toEqual(learning);
    expect(resolveBall({ sourceLanguage: 'zh-TW', learning }).learning.lang).toBe('zh');
  });
  it('restores safe learning defaults and rejects a mismatched grade or silent model consent', () => {
    const ball = resolveBall();
    expect(ball.learning).toMatchObject({ lang: 'en', density: 20, model: 'follow', authorized: false });
    expect(
      resolveBall({ learning: { lang: 'ja', level: 'CET4', types: [], authorized: 'yes' } } as never)
        .learning,
    ).toMatchObject({
      lang: 'ja',
      level: 'auto',
      types: ['word', 'phrase', 'collocation'],
      authorized: false,
    });
  });
  it('keeps bilingual styling independent from translation-only reading', () => {
    expect(resolveBall({ translationStyle: 'unknown' } as never).translationStyle).toBe('plain');
    expect(resolveBall({ translationStyle: 'wave', reading: 'only' }).translationStyle).toBe('wave');
  });
  it('requires explicit opt-in to learn words even with translation-only reading', () => {
    expect(resolveBall().wordLearning).toBe(false);
    expect(resolveBall({ reading: 'only' }).wordLearning).toBe(false);
    expect(resolveBall({ reading: 'only', wordLearning: 'true' } as never).wordLearning).toBe(false);
  });
  it('does not enable auto translation on malformed backup input', () => {
    expect(resolveBall(null as never).auto).toBe(false);
    expect(
      resolveBall({ auto: 'false', actions: [{ id: 'custom:x', name: 42 }] } as never).actions,
    ).toHaveLength(4);
    expect(resolveBall({ auto: 'false' } as never).auto).toBe(false);
  });
  it('keeps built-in identities after sorting and limits site visibility', () => {
    const ball = resolveBall();
    const action = ball.actions[0];
    action.scope.exclude.push('*://example.org/*');
    ball.actions.reverse();
    expect(visibleActions(ball, 'https://example.org/a').map((a) => a.id)).toEqual([
      'tabs',
      'extract',
      'translate',
    ]);
    expect(removeBallAction(ball, action.id).actions).toHaveLength(4);
  });
});
