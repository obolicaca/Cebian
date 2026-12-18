import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MarkdownRenderer } from './MarkdownRenderer';
import { ChatLinkStyleContext } from '@/lib/ui/chat-appearance';
import { CHAT_LINK_STYLES } from '@/lib/persistence/storage';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));
beforeEach(() => {
  vi.stubGlobal('chrome', { runtime: { id: 'test', getURL: (path: string) => 'chrome-extension://test/' + path } });
});
afterEach(() => { vi.unstubAllGlobals(); });

function render(content: string, webLinkChips = true, archivedFilePaths?: Record<string, string>) {
  return renderToStaticMarkup(createElement(MarkdownRenderer, { content, webLinkChips, archivedFilePaths }));
}

it.each(CHAT_LINK_STYLES)('shares the %s style across web, file and folder links', style => {
  const content = '[Web](https://example.com) 📄 [**📄 Report**](#/workspaces/id/a%20b.md) [📁 Folder](#/workspaces/id/docs/)';
  const html = renderToStaticMarkup(createElement(ChatLinkStyleContext.Provider, { value: style },
    createElement(MarkdownRenderer, { content, webLinkChips: true })));
  expect(html.match(/class="chat-web-link /g)).toHaveLength(3);
  expect(html).toContain('title="/workspaces/id/a b.md"');
  expect(html).toContain('title="/workspaces/id/docs/"');
  expect(html).not.toMatch(/[📄📁]/u);
  expect(html.match(/underline-offset-\[0.2em\]/g)?.length ?? 0).toBe(style === 'underline' ? 3 : 0);
});

it('keeps linked images and non-chat links intact', () => {
  expect(render('[**![image](https://example.com/p.png) text**](#/workspaces/id/a.md)')).toContain('<img');
  expect(render('📄 [File](#/workspaces/id/a.md)', false)).toContain('📄');
  expect(render('[File](#/workspaces/id/a.md)', false)).not.toContain('chat-web-link');
  expect(render('[Other](#heading)')).not.toContain('chat-web-link');
});

it('shows the archived path after resolving a historical link', () => {
  const html = render('[File](chrome-extension://old/vfs.html#/workspaces/id/a.md)', true,
    { '/workspaces/id/a.md': '/home/user/archive/a.md' });
  expect(html).toContain('title="/home/user/archive/a.md"');
  expect(html).toContain('href="chrome-extension://test/vfs.html#/home/user/archive/a.md"');
});

it('does not leak react-markdown hast node prop onto table or list DOM elements', () => {
  const html = render('| A | B |\n| --- | --- |\n| 1 | `x` |\n\n- item\n\n> quote\n\n---');
  expect(html).not.toContain('node="[object Object]"');
  expect(html).toContain('<table');
  expect(html).toContain('<td');
});
