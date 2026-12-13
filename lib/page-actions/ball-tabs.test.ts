import { expect, it } from 'vitest';
import { validGroups, unchanged } from './ball-tabs';
it('rejects invalid, duplicate and singleton assignments', () => {
  expect(
    validGroups(
      [
        { name: 'A', indices: [1, 1, 2, 5] },
        { name: 'B', indices: [2, 0] },
      ],
      3,
    ),
  ).toEqual([{ name: 'A', indices: [1, 2] }]);
});
it('undo skips groups whose members changed or moved', () => {
  const before = [
    { id: 1, index: 0 },
    { id: 2, index: 1 },
  ];
  expect(unchanged(before, before)).toBe(true);
  expect(unchanged(before, [before[1]])).toBe(false);
  expect(unchanged(before, [before[0], { id: 2, index: 3 }])).toBe(false);
});
