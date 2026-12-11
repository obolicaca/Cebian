import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import { uiToolRegistry } from '@/lib/tools/ui-registry';
import './ui-registrations';

const { clicks } = vi.hoisted(() => ({ clicks: new Map<string, () => void>() }));
vi.mock('@/lib/i18n', () => ({ getDisplayLanguage: () => 'en', t: (key: string) => key }));
vi.mock('@/lib/browser/file-picker', () => ({ filePicker: {} }));
vi.mock('@/components/ui/button', () => ({
  Button: ({ onClick, children }: ComponentProps<'button'>) => {
    if (onClick) clicks.set(String(children), () => onClick({} as never));
    return children;
  },
}));
afterEach(() => { vi.unstubAllGlobals(); clicks.clear(); });

it('opens the same editable draft on repeated review, including after rendering from history', () => {
  const target = new EventTarget();
  vi.stubGlobal('window', target);
  const review = vi.fn();
  target.addEventListener('cebian:task-draft', event => review((event as CustomEvent).detail));
  const Card = uiToolRegistry.get('draft_task')!.Component;
  const draft = { input: { name: 'News', approvalPolicy: 'full', model: { provider: 'custom:magpie', modelId: 'news-model' } }, confirmationId: 'saved-in-history' };
  const result: ToolResultMessage = { role: 'toolResult', toolName: 'draft_task', toolCallId: 'a', timestamp: 1, isError: false, content: [], details: draft };
  for (let i = 0; i < 2; i++) {
    const html = renderToStaticMarkup(createElement(Card, { toolResult: JSON.parse(JSON.stringify(result)), toolCallId: 'a', args: {}, isPending: false }));
    expect(html).toContain('news-model');
    expect(html).toContain('chat.taskDraft.missing');
    clicks.get('chat.taskDraft.review')!();
  }
  const safeDraft = { ...draft, input: { ...draft.input, approvalPolicy: 'ask' } };
  expect(review.mock.calls).toEqual([[safeDraft], [safeDraft]]);
});
