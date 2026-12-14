import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';
import { extractImages } from '@/lib/agent/attachments';
import { vfs } from '@/lib/persistence/vfs';
import { prepareLibraryDraft } from './library-import';
import { findSkillTokens } from '@/lib/ai-config/skill-tokens';
import { buildSlashPromptBlock } from '@/lib/ai-config/slash-prompt';
import { selectPrompt } from './prompt-reference';
import { createAttachmentPreviews, openLibraryOriginal, openSkillOriginal, openPromptOriginal } from './library-preview';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));
afterEach(() => vi.unstubAllGlobals());

function stubPreviewTabs() {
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
  return tabs;
}

it('opens the matched skill path in the library preview even when the directory differs from the command', async () => {
  const tabs = stubPreviewTabs();
  const pick = { kind: 'file' as const, path: '/uploads/example.md', name: 'example.md' };
  await vfs.writeFile(pick.path, 'example');
  await openLibraryOriginal({
    type: 'file', name: pick.name, librarySource: pick, content: 'example', size: 7, mimeType: 'text/markdown',
  });
  const skill = { name: 'arena', filePath: '~/.cebian/skills/custom #1/SKILL.md' };
  await vfs.writeFile(skill.filePath, '# Arena');
  const [token] = findSkillTokens('/arena draft', [skill], []);
  await openSkillOriginal(token.filePath);
  expect(tabs).toHaveLength(1);
  expect(tabs[0].url).toBe('chrome-extension://test/vfs.html#~/.cebian/skills/custom%20%231/SKILL.md');
});

it('reports a deleted skill even if another skill exists under the displayed name', async () => {
  const tabs = stubPreviewTabs();
  await vfs.writeFile('~/.cebian/skills/arena/SKILL.md', 'Other skill');
  await expect(openSkillOriginal('~/.cebian/skills/gone/SKILL.md')).rejects.toThrow('chat.composer.originalUnavailable');
  expect(tabs).toHaveLength(0);
});

it('rejects restored paths outside a skill directory even when the target exists', async () => {
  const tabs = stubPreviewTabs();
  await vfs.writeFile('~/.cebian/SKILL.md', 'Unrelated');
  await vfs.writeFile('/uploads/SKILL.md', 'Unrelated');
  await vfs.symlink('/uploads', '~/.cebian/skills/linked');
  for (const path of ['~/.cebian/skills/../SKILL.md', '/uploads/SKILL.md', '~/.cebian/skills/linked/SKILL.md']) {
    await expect(openSkillOriginal(path)).rejects.toThrow('chat.composer.originalUnavailable');
  }
  expect(tabs).toHaveLength(0);
});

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
  const tabs = stubPreviewTabs();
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

it('opens the current aliased template while preserving the expanded prompt in the model envelope', async () => {
  const tabs = stubPreviewTabs();
  const filePath = '~/.cebian/prompts/real #1.md';
  await vfs.writeFile(filePath, '---\nname: recap\n---\nRead {{page_title}}');
  const prompt = await selectPrompt({ name: 'recap', filePath }, async () => ({ page_title: 'First' }));
  await vfs.writeFile(filePath, 'Updated {{page_title}}');
  await openPromptOriginal(prompt.filePath);
  expect(tabs[0].url).toBe('chrome-extension://test/vfs.html#~/.cebian/prompts/real%20%231.md');
  expect(buildSlashPromptBlock(prompt)).toBe('<slash-prompt name="recap">\nRead First\n</slash-prompt>');
});

it('rejects missing, deleted, redirected and unrelated prompt paths without guessing from the alias', async () => {
  const tabs = stubPreviewTabs();
  await vfs.writeFile('~/.cebian/prompts/recap.md', 'Other template');
  await vfs.writeFile('~/.cebian/other.md', 'Unrelated');
  await vfs.symlink('/home/user/.cebian/other.md', '~/.cebian/prompts/redirect.md');
  for (const path of [undefined, '~/.cebian/prompts/deleted.md', '~/.cebian/prompts/redirect.md',
    '~/.cebian/prompts/../other.md', '~/.cebian/other.md']) {
    await expect(openPromptOriginal(path)).rejects.toThrow('chat.composer.originalUnavailable');
  }
  expect(tabs).toHaveLength(0);
});

it.each([
  { type: 'file' as const, name: 'private.md', content: 'confidential', mimeType: 'text/markdown', size: 12 },
  { type: 'folder' as const, name: 'private', fileCount: 1, files: [{ path: 'nested/a', data: 'YQ==' }] },
])('navigates to an opaque local preview and stops serving a replaced draft $type', async attachment => {
  const tabs = stubPreviewTabs();
  const connections = new Set<unknown>();
  Object.assign(chrome.runtime, { onConnect: {
    addListener: (listener: unknown) => connections.add(listener),
    removeListener: (listener: unknown) => connections.delete(listener),
  } });
  const original = '~/.cebian/prompts/demo.md';
  await vfs.writeFile(original, 'template');
  await openPromptOriginal(original);
  let draft = [attachment];
  const previews = createAttachmentPreviews(() => draft);
  await previews.open(attachment);
  expect(tabs).toHaveLength(1);
  expect(tabs[0].url).toMatch(/^chrome-extension:\/\/test\/vfs.html#attachment=[\da-f-]{36}$/);
  const url = tabs[0].url;
  previews.sync();
  expect(connections.size).toBe(1);
  draft = [{ ...attachment }];
  previews.sync();
  expect(connections.size).toBe(0);
  await previews.open(attachment);
  expect(connections.size).toBe(0);
  await previews.open(draft[0]);
  expect(tabs[0].url).not.toBe(url);
  previews.clear();
  expect(connections.size).toBe(0);
});
