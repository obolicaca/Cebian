import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { extractImages } from '@/lib/agent/attachments';
import { vfs } from '@/lib/persistence/vfs';
import { prepareLibraryDraft } from './library-import';
import { openLibraryOriginal } from './library-preview';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));
afterEach(() => vi.unstubAllGlobals());

it('opens imported images in the same preview tab and leaves local copies and outgoing bytes alone', async () => {
  vi.stubGlobal('FileReader', class {
    result = 'data:image/png;base64,AQ==';
    onload?: () => void;
    readAsDataURL() { this.onload?.(); }
  });
  const picks = ['a', 'b'].map(dir => ({ kind: 'file' as const, path: `/uploads/${dir}/a #.png`, name: 'a #.png' }));
  for (const pick of picks) await vfs.writeFile(pick.path, new Uint8Array([1]));
  const { attachments: [first, second] } = await prepareLibraryDraft(picks, {
    slots: 2, images: true, signal: new AbortController().signal,
  });
  const tabs: { id: number; windowId: number; url: string; pendingUrl?: string }[] = [];
  vi.stubGlobal('chrome', {
    runtime: { getURL: (path: string) => 'chrome-extension://test' + path },
    windows: { getCurrent: async () => ({ id: 7 }) },
    tabs: {
      create: async ({ windowId }: { windowId: number }) => {
        const tab = { id: tabs.length, windowId, url: '' };
        tabs.push(tab);
        return tab;
      },
      get: async (id: number) => tabs[id],
      update: async (id: number, change: object) => Object.assign(tabs[id], change),
    },
  });
  await openLibraryOriginal({ ...first, librarySource: undefined });
  expect(tabs).toHaveLength(0);
  await openLibraryOriginal(first);
  expect(tabs[0].url).toBe('chrome-extension://test/vfs.html#/uploads/a/a%20%23.png');
  tabs[0].pendingUrl = tabs[0].url;
  tabs[0].url = 'about:blank';
  await openLibraryOriginal(first);
  expect(tabs).toHaveLength(1);
  expect(tabs[0].pendingUrl).toContain('/uploads/a/');
  await openLibraryOriginal(second);
  expect(tabs).toHaveLength(1);
  expect(tabs[0].url).toBe('chrome-extension://test/vfs.html#/uploads/b/a%20%23.png');
  expect(extractImages([first])).toEqual([{ type: 'image', mimeType: 'image/png', data: 'AQ==' }]);
  tabs[0].pendingUrl = 'https://example.org/';
  await openLibraryOriginal(first);
  expect(tabs[0].url).toContain('/uploads/b/');
  expect(tabs[1].windowId).toBe(7);
  tabs[1].windowId = 8;
  await openLibraryOriginal(second);
  expect(tabs[2].windowId).toBe(7);
  tabs[2].url = 'chrome-extension://test/vfs.html.extra';
  await Promise.all([openLibraryOriginal(second), openLibraryOriginal(first)]);
  expect(tabs).toHaveLength(4);
  expect(tabs[3].url).toContain('/uploads/a/');
  await vfs.rm(picks[0].path);
  await expect(openLibraryOriginal(first)).rejects.toThrow('chat.composer.originalUnavailable');
});
