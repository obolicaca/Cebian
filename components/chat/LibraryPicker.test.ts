import { createRequire } from 'node:module';
import { act, createElement, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LibraryPicker } from './LibraryPicker';

// Use the DOM implementation bundled with the project's WXT test runtime.
const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');
const entries = vi.hoisted(() => [
  { path: '/uploads/project', name: 'project', isDirectory: true },
  { path: '/uploads/project/note.md', name: 'note.md', isDirectory: false },
  { path: '/uploads/note.md', name: 'note.md', isDirectory: false },
  { path: '/workspaces/11111111-1111-4111-8111-111111111111/uploads/.library-imports/22222222-2222-4222-8222-222222222222/copy.md', name: 'copy.md', isDirectory: false },
]);
vi.mock('@/lib/library/files', () => ({
  listLatestLibraryEntries: async () => [entries[0], entries[2]], listLibraryTree: async () => entries,
  listLibraryDirectory: async (path: string) => path === '/' ? [{ path: '/uploads', name: 'uploads', isDirectory: true }]
    : entries.filter(e => e.path.slice(0, e.path.lastIndexOf('/')) === path),
}));
vi.mock('@/lib/library/favorites', () => ({ listLibraryFavorites: async () => [
  { id: 'f', kind: 'file', path: '/uploads/note.md', title: 'note.md' },
  { id: 's', kind: 'messages', title: 'Excerpt', messages: [{ role: 'user', content: 'question' }, { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }] },
  { id: 'magpie', kind: 'messages', title: 'Magpie', messages: [{ role: 'assistant', content: [
    { type: 'thinking', thinking: 'private reasoning' }, { type: 'text', text: 'Visible ' },
    { type: 'redacted_thinking', data: 'private payload' }, { type: 'text', text: 'reply' },
  ] }] },
  { id: 'tool', kind: 'messages', title: 'Tool output', messages: [{ role: 'toolResult', toolName: 'read', content: [{ type: 'text', text: 'Saved result' }] }] },
  ...[{ role: 'user', content: [{ type: 'image', data: 'AA==' }] }, { role: 'user', content: '<attachments>file</attachments>\n<user-request>\nread\n</user-request>' }, { role: 'assistant', content: [{ type: 'toolCall' }] }, { role: 'assistant', content: [{ type: 'thinking' }, { type: 'text', text: 'caption' }, { type: 'audio' }] }].map((message, i) => ({ id: 'unsupported'+i, kind: 'messages', title: 'Mixed'+i, messages: [{ role: 'user', content: 'plain' }, message] })),
  { id: 'c', kind: 'conversation', title: 'Whole chat' },
] }));
vi.mock('@/lib/persistence/db', () => ({ getSessionLabels: async () => [] }));
vi.mock('@/lib/persistence/vfs', () => ({ vfs: { lstat: async () => ({ mtimeMs: Date.now() }) } }));
vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));
vi.mock('@/components/ui/dialog', () => ({ Dialog: ({ children }: PropsWithChildren) => children, DialogContent: ({ children }: PropsWithChildren) => children, DialogTitle: ({ children }: PropsWithChildren) => children }));
let root: Root;
const close = vi.fn(), confirm = vi.fn(async () => {});
beforeEach(async () => {
  const { window } = parseHTML('<html><body><main></main></body></html>');
  for (const key of ['window', 'document', 'HTMLElement', 'Event']) vi.stubGlobal(key, window[key]);
  vi.stubGlobal('getComputedStyle', () => ({ animationName: 'none' }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.querySelector('main')!);
  await act(async () => root.render(createElement(LibraryPicker, { onClose: close, onConfirm: confirm })));
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); vi.clearAllMocks(); });
const button = (label: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === label)!;
const click = (element: HTMLElement) => act(async () => element.click());
const box = (name: string) => document.querySelector<HTMLElement>(`[role="checkbox"][aria-label="${name}"]`)!;
it('only confirms checked items, not folders opened by name', async () => {
  expect(button('chat.libraryPicker.confirm').disabled).toBe(true);
  await click(button('project'));
  expect(button('chat.libraryPicker.confirm').disabled).toBe(true);
  await click(box('note.md'));
  await click(button('chat.libraryPicker.confirm'));
  expect(confirm).toHaveBeenCalledWith([{ kind: 'file', path: '/uploads/project/note.md', name: 'note.md' }]);
});
it('mixes across views, replaces descendants with their folder, and preserves distinct paths', async () => {
  await click(box('note.md')); await click(button('project')); await click(box('note.md'));
  await click(button('vfs.library.tab.favorites'));
  expect(box('note.md').getAttribute('aria-checked')).toBe('true');
  expect(button('Whole chat')).toBeUndefined();
  await click(button('Excerpt'));
  expect(document.body.textContent).toContain('User: question\n\nAssistant: answer');
  await click(button('common.back')); await click(box('Excerpt'));
  await click(button('vfs.library.tab.directory'));
  expect(box('vfs.library.uploads')).toBeNull();
  await click(button('vfs.library.uploads')); await click(box('project'));
  await click(button('chat.libraryPicker.confirm'));
  expect(confirm).toHaveBeenCalledWith([{ kind: 'file', name: 'note.md', path: '/uploads/note.md' },
    { kind: 'snippet', title: 'Excerpt', text: 'User: question\n\nAssistant: answer' }, { kind: 'folder', path: '/uploads/project', name: 'project' }]);
});
it('keeps same-name files from different paths and preserves them on import failure', async () => {
  confirm.mockRejectedValueOnce(new Error('note.md: unreadable'));
  await click(box('note.md')); await click(button('project')); await click(box('note.md'));
  await click(button('chat.libraryPicker.confirm'));
  expect(confirm).toHaveBeenCalledWith([
    { kind: 'file', path: '/uploads/note.md', name: 'note.md' },
    { kind: 'file', path: '/uploads/project/note.md', name: 'note.md' },
  ]);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('note.md: unreadable');
  expect(close).not.toHaveBeenCalled();
  await click(box('note.md')); await click(button('chat.libraryPicker.confirm'));
  expect(confirm).toHaveBeenLastCalledWith([{ kind: 'file', path: '/uploads/note.md', name: 'note.md' }]);
  expect(close).toHaveBeenCalledOnce();
});
it('cancels without confirming pending picks', async () => {
  await click(box('project')); await click(button('common.cancel'));
  expect(confirm).not.toHaveBeenCalled(); expect(close).toHaveBeenCalledOnce();
});

it('preserves saved text from tool results with its original role', async () => {
  await click(button('vfs.library.tab.favorites'));
  await click(box('Tool output'));
  await click(button('chat.libraryPicker.confirm'));
  expect(confirm).toHaveBeenCalledWith([{ kind: 'snippet', title: 'Tool output', text: 'Tool (read): Saved result' }]);
});

it('hides imported snapshot copies from Latest search but not File directory search', async () => {
  async function search() {
    const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => { input.value = '.md'; input.dispatchEvent(new Event('input', { bubbles: true })); });
  }
  await search();
  expect(document.querySelectorAll('[role="checkbox"][aria-label="note.md"]')).toHaveLength(2);
  expect(box('copy.md')).toBeNull();
  await click(button('vfs.library.tab.directory')); await search();
  expect(box('copy.md')).not.toBeNull();
});

it('rejects the entire mixed snippet and explains how to import a text-only selection', async () => {
  await click(button('vfs.library.tab.favorites'));
  for (const name of ['Mixed0','Mixed1','Mixed2','Mixed3']) {
    expect(box(name).hasAttribute('disabled')).toBe(true);
    await click(button(name));
    expect(document.body.textContent).toContain('chat.libraryPicker.unsupportedSnippet');
    await click(button('common.back'));
  }
});
it('removes an unavailable pick directly after failure while keeping another tab’s selection', async () => {
  await click(box('note.md')); await click(button('vfs.library.tab.favorites')); await click(box('Excerpt'));
  await click(button('vfs.library.tab.directory')); confirm.mockRejectedValueOnce(new Error('file missing'));
  await click(button('chat.libraryPicker.confirm'));
  await click(document.querySelector<HTMLButtonElement>('button[title="/uploads/note.md"]')!);
  await click(button('chat.libraryPicker.confirm'));
  expect(confirm).toHaveBeenLastCalledWith([{kind:'snippet', title:'Excerpt', text:'User: question\n\nAssistant: answer'}]);
});

it('previews and imports only the visible text of a Magpie reply with reasoning metadata', async () => {
  await click(button('vfs.library.tab.favorites'));
  await click(button('Magpie'));
  expect(document.body.textContent).toContain('Assistant: Visible reply');
  expect(document.body.textContent).not.toMatch(/private reasoning|private payload/);
  await click(button('common.back')); await click(box('Magpie'));
  await click(button('chat.libraryPicker.confirm'));
  expect(confirm).toHaveBeenCalledWith([{ kind: 'snippet', title: 'Magpie', text: 'Assistant: Visible reply' }]);
});
