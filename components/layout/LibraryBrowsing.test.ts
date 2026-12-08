import { expect, test } from 'vitest';
import { libraryView } from '@/lib/library/view';
import { browsingScope, openLibraryDirectory, directoryCrumbs } from './LibraryBrowsing';

test('Latest and Favorites drill down in place, search globally in Latest and restore the level when cleared', () => {
  const home = libraryView('latest');
  expect(browsingScope(home)).toBe('latest');
  const folder = openLibraryDirectory(home, '/uploads/project/plans');
  expect(folder.tab).toBe('latest');
  expect(browsingScope(folder)).toBe('/uploads/project/plans');
  expect(browsingScope({ ...folder, query: 'quote' })).toBe('tree');
  expect(browsingScope({ ...folder, query: '' })).toBe(folder.directory);
  expect(directoryCrumbs(folder, '/uploads/project')).toEqual(['/uploads/project','/uploads/project/plans']);
  expect(openLibraryDirectory(folder, '/').tab).toBe('latest');
  expect(browsingScope(openLibraryDirectory(libraryView('favorites'), '/uploads/project'))).toBe('/uploads/project');
});
