import { expect, it } from 'vitest';
import { shortenFileName } from './FileLinkLabel';

it('keeps short names and preserves a file extension at narrow widths', () => {
  const fits = (s: string) => s.length <= 7;
  expect(shortenFileName('a.xlsx', fits)).toBe('a.xlsx');
  expect(shortenFileName('Analysis.xlsx', fits)).toBe('A….xlsx');
  expect(shortenFileName('工作区下的发布资料', fits)).toBe('工作区…布资料');
});

it('never splits an emoji or a combining character at an ellipsis', () => {
  const parts = new Intl.Segmenter();
  expect(shortenFileName('👩‍💻工作资料é', s => Array.from(parts.segment(s)).length <= 3)).toBe('👩‍💻…é');
});
