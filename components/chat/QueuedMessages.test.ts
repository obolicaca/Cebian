import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { attachmentToken } from '@/lib/agent/attachment-tokens';
import { quoteToken } from '@/lib/agent/quote-tokens';
import { tabReferenceToken } from '@/lib/agent/tab-references';
import type { QueuedPromptView } from '@/lib/ipc/protocol';
import { QueuedMessages } from './QueuedMessages';

vi.mock('@/lib/i18n', () => ({ t: (key: string, args: string[] | number = []) => [key, args].join(' ').trim() }));

const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

async function openQueue(queue: QueuedPromptView[]) {
  const { window } = parseHTML('<html><body><main></main></body></html>');
  for (const key of ['window', 'document', 'HTMLElement', 'Event', 'MutationObserver', 'Node', 'Element']) vi.stubGlobal(key, window[key]);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('getComputedStyle', () => ({ animationName: 'none' }));
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const root = createRoot(document.querySelector('main')!);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
  const onMove = vi.fn();
  await act(async () => root.render(createElement(QueuedMessages, {
    queue, paused: false, onMove, onSendNow: vi.fn(), onEdit: vi.fn(), onRemove: vi.fn(),
  })));
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
  return { list: document.querySelector('ul')!, onMove };
}

it('纯附件行的标题和正文显示文件名，无名称时显示附件数量，均保留计数', async () => {
  const { list } = await openQueue([
    { id: 'a', text: 'notes.txt', status: 'queued', attachmentCount: 1 },
    { id: 'b', text: '', status: 'queued', attachmentCount: 1 },
  ]);
  const count = 'chat.composer.queue.attachmentCount 1';
  for (const [index, title] of ['notes.txt', count].entries()) {
    const row = list.children[index];
    expect(row.querySelector(`[title="${title}"]`)?.textContent).toBe(title);
    expect(row.textContent).toBe(title + '1');
  }
});

it('队列正文和标题展示引用并隐藏附件标记，保留附件数量与原始输入', async () => {
  const tab = tabReferenceToken({ id: 'page', tabId: 7, url: 'https://example.org/', title: 'Notes' });
  const text = ['Review', tab, quoteToken('draft'), attachmentToken(crypto.randomUUID())].join(' ');
  const item = { id: 'a', text, status: 'queued' as const, attachmentCount: 1 };
  const { list } = await openQueue([item]);
  expect(list.textContent).not.toContain('cebian-attachment');
  const title = 'Review @Notes “draft”';
  expect(list.querySelector(`[title="${title}"]`)?.textContent).toBe(title);
  expect(list.querySelector('[title="chat.composer.queue.attachmentCount 1"]')?.textContent).toBe('1');
  expect(item.text).toBe(text);
});

it('从手柄上半部拖到末行底边按预览落位，越界松手则取消', async () => {
  const queue = ['a', 'b', 'c'].map(id => ({ id, text: id, status: 'queued' as const, attachmentCount: 0 }));
  const { list, onMove } = await openQueue(queue);
  const grip = list.querySelector<HTMLButtonElement>('[aria-label="chat.composer.queue.reorder 1"]')!;
  grip.setPointerCapture = vi.fn();
  list.getBoundingClientRect = () => ({ top: 0, bottom: 122, left: 0, right: 300 } as DOMRect);
  Array.from(list.children).forEach((row, i) => {
    row.getBoundingClientRect = () => ({ top: i * 42, bottom: i * 42 + 38, height: 38 } as DOMRect);
  });
  const pointer = async (type: string, clientY: number) => act(async () => {
    grip.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), {
      pointerId: 1, button: 0, isPrimary: true, clientX: 12, clientY,
    }));
  });
  await pointer('pointerdown', 8);
  await pointer('pointerup', 123);
  expect(onMove).not.toHaveBeenCalled();
  await pointer('pointerdown', 8);
  await pointer('pointermove', 121);
  await pointer('pointerup', 121);
  expect(onMove).toHaveBeenCalledExactlyOnceWith({
    id: 'a', targetId: 'c', expected: queue.map(({ id, status }) => ({ id, status })),
  });
});
