import { describe, expect, it, vi } from 'vitest';
import type { EditorView } from '@codemirror/view';
import { composerKeydown } from './composer-keyboard';

interface FakeEvent {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing: boolean;
  keyCode: number;
  isTrusted: boolean;
  defaultPrevented: boolean;
  target: unknown;
  preventDefault(): void;
}

function fakeEvent(overrides: Partial<FakeEvent> = {}): FakeEvent {
  return {
    key: 'Enter',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    keyCode: 13,
    isTrusted: true,
    defaultPrevented: false,
    target: null,
    preventDefault() { this.defaultPrevented = true; },
    ...overrides,
  };
}

function setup() {
  let captured: ((event: FakeEvent) => void) | null = null;
  const contentDOM = {
    addEventListener: (_type: string, handler: (event: FakeEvent) => void, capture?: boolean) => {
      expect(capture).toBe(true);
      captured = handler;
    },
    removeEventListener: () => { captured = null; },
  };
  const view = { contentDOM, composing: false } as unknown as EditorView;
  const dispatch = (event: FakeEvent) => {
    event.target = contentDOM;
    captured?.(event);
  };
  return { view, dispatch, contentDOM };
}

describe('composerKeydown', () => {
  it('捕获阶段用原始事件处理 Enter 并立即 preventDefault（Vivaldi 面板丢修饰键兜底）', () => {
    const { view, dispatch } = setup();
    const seen: Array<{ shift: boolean; ctrl: boolean }> = [];
    const { keydown, listen } = composerKeydown(event => {
      seen.push({ shift: event.shiftKey, ctrl: event.ctrlKey });
      return true;
    });
    const unlisten = listen(view);
    const shiftEnter = fakeEvent({ shiftKey: true });
    dispatch(shiftEnter);
    expect(seen).toEqual([{ shift: true, ctrl: false }]);
    expect(shiftEnter.defaultPrevented).toBe(true);
    expect(keydown(shiftEnter as unknown as KeyboardEvent, view)).toBe(false);
    const ctrlEnter = fakeEvent({ ctrlKey: true });
    dispatch(ctrlEnter);
    expect(seen[1]).toEqual({ shift: false, ctrl: true });
    unlisten?.();
    const after = fakeEvent({ shiftKey: true });
    dispatch(after);
    expect(seen).toHaveLength(2);
    expect(after.defaultPrevented).toBe(false);
  });

  it('未消费的 Enter 不 preventDefault，交还编辑器默认行为', () => {
    const { view, dispatch } = setup();
    const { listen } = composerKeydown(() => false);
    const unlisten = listen(view);
    const event = fakeEvent();
    dispatch(event);
    expect(event.defaultPrevented).toBe(false);
    unlisten?.();
  });

  it('IME 组合期间不接管 Enter', () => {
    const { view, dispatch } = setup();
    const onKeyDown = vi.fn(() => true);
    const { listen } = composerKeydown(onKeyDown);
    const unlisten = listen(view);
    const composing = fakeEvent({ isComposing: true });
    dispatch(composing);
    expect(onKeyDown).not.toHaveBeenCalled();
    expect(composing.defaultPrevented).toBe(false);
    unlisten?.();
  });

  it('非 Enter 键仍走 CM 代理路径', () => {
    const { view } = setup();
    const onKeyDown = vi.fn(() => true);
    const { keydown } = composerKeydown(onKeyDown);
    const letter = fakeEvent({ key: 'a' });
    expect(keydown(letter as unknown as KeyboardEvent, view)).toBe(true);
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    const enter = fakeEvent();
    expect(keydown(enter as unknown as KeyboardEvent, view)).toBe(false);
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });
});
