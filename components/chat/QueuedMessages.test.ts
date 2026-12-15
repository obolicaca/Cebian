import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { QueuedMessages } from './QueuedMessages';

vi.mock('@/lib/i18n', () => ({ t: (key: string, args: string[] | number = []) => [key, args].join(' ').trim() }));

const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

it('从手柄上半部拖到末行底边按预览落位，越界松手则取消', async () => {
  const { window } = parseHTML('<html><body><main></main></body></html>');
  for (const key of ['window', 'document', 'HTMLElement', 'Event', 'MutationObserver', 'Node', 'Element']) vi.stubGlobal(key, window[key]);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('getComputedStyle', () => ({ animationName: 'none' }));
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const root = createRoot(document.querySelector('main')!);
  const queue = ['a', 'b', 'c'].map(id => ({ id, text: id, status: 'queued' as const, attachmentCount: 0 }));
  const onMove = vi.fn();
  try {
    await act(async () => root.render(createElement(QueuedMessages, {
      queue, paused: false, onMove, onSendNow: vi.fn(), onEdit: vi.fn(), onRemove: vi.fn(),
    })));
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
    const list = document.querySelector('ul')!;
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
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
