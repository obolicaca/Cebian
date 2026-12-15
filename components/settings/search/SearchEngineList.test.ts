import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { listSearchEngines } from '@/lib/search/engines';
import { SearchEngineList } from './SearchEngineList';

vi.mock('@/lib/i18n', () => ({ t: (key: string, args: string[] = []) => [key, ...args].join(' ') }));
const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

async function openList() {
  const { window } = parseHTML('<html><body><main></main></body></html>');
  for (const key of ['window', 'document', 'HTMLElement', 'HTMLFormElement', 'HTMLInputElement', 'Event', 'MutationObserver', 'Node', 'Element']) vi.stubGlobal(key, window[key]);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const root = createRoot(document.querySelector('main')!);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
  const engines = listSearchEngines({ builtin: { bing: { enabled: false } }, custom: [] });
  const onMove = vi.fn(async (_id: string, _target: string | 1 | -1) => true);
  const render = (items = engines) => act(async () => root.render(createElement(SearchEngineList, {
    engines: items, onMove, onToggle: vi.fn(), onReset: vi.fn(), onDelete: vi.fn(), onCreate: vi.fn(), onEdit: vi.fn(),
  })));
  await render();
  const list = document.querySelector('ul')!;
  const grip = list.querySelector<HTMLButtonElement>(`[aria-label="settings.chat.search.reorder ${engines[0].name}"]`)!;
  return { list, grip, engines, render, onMove };
}

it('滚动后按当前落点提交一次，原位、越界、取消和失去捕获均不提交', async () => {
  const { list, grip, onMove } = await openList();
  let top = 100;
  // 滚动后列表仍延伸到导航下方，矩形内被遮挡的部分不能作为落点。
  const nav = document.createElement('nav');
  document.body.prepend(nav);
  document.elementFromPoint = (_x, y) => y < 90 ? nav : list;
  list.getBoundingClientRect = () => ({ top, bottom: top + 250, left: 20, right: 320 } as DOMRect);
  Array.from(list.children).forEach((row, i) => {
    row.getBoundingClientRect = () => ({ top: top + i * 50, bottom: top + i * 50 + 50, height: 50 } as DOMRect);
  });
  grip.setPointerCapture = vi.fn();
  const pointer = (type: string, clientY: number) => act(async () => {
    grip.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), {
      pointerId: 3, button: 0, isPrimary: true, clientX: 32, clientY,
    }));
  });
  for (const cancel of ['pointercancel', 'lostpointercapture', 'Escape']) {
    await pointer('pointerdown', 110);
    await pointer('pointermove', 230);
    if (cancel === 'Escape') await act(async () => {
      grip.dispatchEvent(Object.assign(new Event('keydown', { bubbles: true }), { key: cancel }));
    });
    else await pointer(cancel, 230);
    await pointer('pointerup', 230);
  }
  await pointer('pointerdown', 110);
  await pointer('pointerup', 110);
  await pointer('pointerdown', 110);
  await pointer('pointerup', 351);
  expect(onMove).not.toHaveBeenCalled();
  await pointer('pointerdown', 110);
  await pointer('pointermove', 249);
  top = 0;
  await act(async () => { window.dispatchEvent(new Event('scroll')); });
  await pointer('pointerup', 75);
  expect(onMove).not.toHaveBeenCalled();
  top = 100;
  await pointer('pointerdown', 110);
  await pointer('pointermove', 249);
  top = 0;
  await act(async () => { window.dispatchEvent(new Event('scroll')); });
  await pointer('pointerup', 249);
  expect(onMove).toHaveBeenCalledExactlyOnceWith('bing', 'baidu');
});

it('保存失败保持已确认的首选和序号，之后的外部排序不会抢回焦点', async () => {
  const { list, grip, engines, render, onMove } = await openList();
  grip.focus = vi.fn();
  grip.scrollIntoView = vi.fn();
  Object.defineProperty(document, 'activeElement', { value: document.body, configurable: true });
  onMove.mockResolvedValueOnce(false);
  await act(async () => {
    grip.dispatchEvent(Object.assign(new Event('keydown', { bubbles: true }), { key: 'ArrowDown' }));
  });
  expect(onMove).toHaveBeenCalledOnce();
  expect(list.children[0].textContent).toContain('1' + engines[0].name);
  expect(list.children[1].textContent).toContain('settings.chat.search.preferred');
  await render([engines[1], engines[0], ...engines.slice(2)]);
  expect(grip.focus).not.toHaveBeenCalled();
});

it('键盘边界不提交，停用项移动后焦点跟随手柄且首选仍是首个启用项', async () => {
  const { list, grip, engines, render, onMove } = await openList();
  const keyDown = (key: string) => act(async () => {
    grip.dispatchEvent(Object.assign(new Event('keydown', { bubbles: true }), { key }));
  });
  await keyDown('ArrowUp');
  expect(onMove).not.toHaveBeenCalled();
  grip.focus = vi.fn();
  grip.scrollIntoView = vi.fn();
  Object.defineProperty(document, 'activeElement', { value: document.body, configurable: true });
  await keyDown('ArrowDown');
  expect(onMove).toHaveBeenCalledExactlyOnceWith('bing', 1);
  await render([engines[1], engines[0], ...engines.slice(2)]);
  expect(list.children[0].textContent).toContain('settings.chat.search.preferred');
  expect(list.children[1].contains(grip)).toBe(true);
  expect(grip.focus).toHaveBeenCalled();
  await render(engines.map(engine => ({ ...engine, enabled: false })));
  expect(list.textContent).not.toContain('settings.chat.search.preferred');
  expect(document.body.textContent).toContain('settings.chat.search.allDisabled');
});
