import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { TurnNavigation } from '@/components/chat/TurnNavigation';

vi.mock('@/lib/i18n', () => ({ t: (key: string, args: string[] = []) => [key, ...args].join(" ") }));

it('introduces a navigation landmark with one button per turn at the fourth question', () => {
  const render = (count: number) => renderToStaticMarkup(createElement(TurnNavigation, {
    turns: Array.from({ length: count }, (_, startIndex) => ({
      startIndex, question: 'Question', answer: '', outputs: [],
    })),
    viewport: null, bookmarks: new Set<string>(), setBookmarked: async () => {}, onNavigate: () => {},
  }));
  expect(render(3)).toBe('');
  expect(render(4)).toContain('<nav');
  expect(render(4).match(/<button /g)).toHaveLength(4);
});

it('announces bookmarked turns alongside their question and ordinal', () => {
  const markup = renderToStaticMarkup(createElement(TurnNavigation, {
    turns: ['Plan', 'Build', 'Review', 'Ship'].map((question, startIndex) => ({
      startIndex, entryId: question, question, answer: '', outputs: [],
    })),
    viewport: null, bookmarks: new Set(['Review']), setBookmarked: async () => {}, onNavigate: () => {},
  }));
  expect(markup).toContain('aria-label="chat.turnNavigation.turn 3 Review · chat.turnNavigation.bookmarked"');
  expect(markup.match(/class="turn-navigation-mark"/g)).toHaveLength(1);
  expect(markup).toMatch(/aria-label="chat.turnNavigation.turn 3 Review · chat.turnNavigation.bookmarked"[^>]*><span class="turn-navigation-tick"[^>]*><\/span><span class="turn-navigation-mark"/);
});
