import { createRequire } from 'node:module';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { pageInteractionSettings, resolvePageInteractionSettings } from '@/lib/persistence/storage';
import { BALL_TASK_PORT } from '@/lib/page-actions/types';
import { FloatingBall } from './FloatingBall';

vi.mock('./BallMenu', () => ({ BallMenu: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/lib/i18n', () => ({ t: (key: string) => key }));

const require = createRequire(import.meta.url);
const { parseHTML } = createRequire(require.resolve('wxt'))('linkedom');

it('只在允许显示的页面接收状态，前进后退、开关和网站规则变化清除旧提示', async () => {
  fakeBrowser.reset();
  const { window } = parseHTML('<html><body><main></main></body></html>');
  for (const key of ['window', 'document', 'HTMLElement', 'Event', 'Node', 'Element'])
    vi.stubGlobal(key, window[key]);
  vi.stubGlobal('location', { href: 'https://example.org/a' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const listeners = new Set<(port: unknown) => void>();
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('chrome', { runtime: { id: 'test', sendMessage, onConnect: {
    addListener: listeners.add.bind(listeners), removeListener: listeners.delete.bind(listeners),
  } } });
  const root = createRoot(document.querySelector('main')!);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
  const settings = resolvePageInteractionSettings({ ballPages: { include: [], exclude: ['https://example.org/b'] } });
  const save = () => act(async () => pageInteractionSettings.setValue(settings));
  await save();
  await act(async () => root.render(createElement(FloatingBall)));
  expect(document.querySelector('button')).toBeTruthy();
  expect(sendMessage).toHaveBeenCalledWith(BALL_TASK_PORT);
  function connect() {
    let receive!: (message: string) => void;
    let lost!: () => void;
    const disconnect = vi.fn();
    const postMessage = vi.fn();
    for (const listener of listeners) listener({
      name: BALL_TASK_PORT, postMessage, disconnect,
      onMessage: { addListener: (fn: typeof receive) => { receive = fn; } },
      onDisconnect: { addListener: (fn: typeof lost) => { lost = fn; } },
    });
    expect(postMessage).toHaveBeenCalledWith('ready');
    return { receive, lost, disconnect };
  }
  const label = () => document.querySelector('[role="status"]')?.textContent;
  const first = connect();
  await act(async () => first.receive('running'));
  expect(label()).toBe('common.session.running');
  await act(async () => { window.dispatchEvent(new Event('pagehide')); });
  expect(first.disconnect).toHaveBeenCalledOnce();
  expect(label()).toBeFalsy();
  await act(async () => { window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })); });
  expect(sendMessage).toHaveBeenCalledTimes(2);
  const next = connect();
  await act(async () => { next.receive('approval'); first.lost(); first.receive('running'); });
  expect(label()).toBe('common.taskActivity.approval');
  await act(async () => next.lost());
  expect(label()).toBeFalsy();
  const active = connect();
  await act(async () => active.receive('answer'));
  expect(label()).toBe('common.taskActivity.answer');
  settings.ball.showTaskStatus = false;
  await save();
  expect(active.disconnect).toHaveBeenCalledOnce();
  expect(document.querySelector('button')).toBeTruthy();
  expect(listeners.size).toBe(0);
  settings.ball.showTaskStatus = true;
  await save();
  expect(listeners.size).toBe(1);
  location.href = 'https://example.org/b';
  await act(async () => { window.dispatchEvent(new Event('popstate')); });
  expect(document.querySelector('button')).toBeNull();
  expect(listeners.size).toBe(0);
  location.href = 'https://example.org/a';
  await act(async () => { window.dispatchEvent(new Event('popstate')); });
  expect(listeners.size).toBe(1);
  settings.showFloatingBall = false;
  await save();
  expect(listeners.size).toBe(0);
});
