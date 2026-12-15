import 'fake-indexeddb/auto';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { publishTasks } from '@/hooks/useLiveTasks';
import { db, recordConversationPage, toSessionRecord } from '@/lib/persistence/db';
import { ConversationWebPages } from './ConversationWebPages';

vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));

const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

it.each([true, false])('keeps expanded=%s across the gap between first approval and recorded interaction', async expanded => {
  const { window } = parseHTML('<html><body><main></main></body></html>');
  for (const key of ['window', 'document', 'HTMLElement', 'Event', 'MutationObserver', 'Node', 'Element']) vi.stubGlobal(key, window[key]);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('getComputedStyle', () => ({ animationName: 'none' }));
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const tab = { id: 7, url: 'https://example.org/', title: 'Example' };
  const event = { addListener: vi.fn(), removeListener: vi.fn() };
  vi.stubGlobal('chrome', { tabs: { get: async () => tab, onUpdated: event, onRemoved: event } });
  const sessionId = crypto.randomUUID();
  const root = createRoot(document.querySelector('main')!);
  const trigger = () => document.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
  try {
    await db.sessions.put(toSessionRecord({ id: sessionId, createdAt: 1, updatedAt: 1, messages: [] }));
    publishTasks([{ sessionId, status: 'approval', waitingTab: 7, tabs: [] }]);
    const pages = createElement(ConversationWebPages, { sessionId, draft: '', running: true, disabled: false, onReference: vi.fn() });
    await act(async () => root.render(createElement(TooltipProvider, { children: pages })));
    await act(async () => trigger().click());
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    if (!expanded) await act(async () => trigger().click());

    await act(async () => publishTasks([{ sessionId, status: 'running', waitingTab: undefined, tabs: [] }]));
    await act(async () => publishTasks([{ sessionId, status: 'running', waitingTab: undefined, tabs: [7] }]));
    await act(async () => {
      await recordConversationPage(sessionId, {
        tabId: 7, title: tab.title, url: tab.url, operation: 'interact', started: 2, callId: 'click', status: 'active',
      });
    });
    await vi.waitFor(() => expect(trigger()?.getAttribute('aria-expanded')).toBe(String(expanded)));
    if (expanded) expect(document.querySelector('li [aria-label="common.session.running"]')).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    publishTasks([]);
    vi.unstubAllGlobals();
  }
});
