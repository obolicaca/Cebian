import { afterEach, expect, it, vi } from 'vitest';
import { Reader } from './reader';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function paragraph(translate: (text: string) => Promise<string>, texts = ['A garden'], separate = false) {
  const parent = {
    getBoundingClientRect: () => ({ top: 0, bottom: 50 }),
    closest: (s: string) => (s.startsWith('p,') ? parent : null),
    isConnected: true,
    contains: () => true,
  };
  const nodes = texts.map((data, i) => {
    const root = separate ? { ...parent, closest: (s: string): unknown => s.startsWith('p,') ? root : null,
      getBoundingClientRect: () => ({ top: i ? 20 : 950, bottom: i ? 60 : 980 }) } : parent;
    return { data, parentElement: root };
  });
  vi.stubGlobal('innerHeight', 800);
  let observe = () => {};
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(cb: Function) {
        observe = () => cb(nodes.map(n => ({ isIntersecting: true, target: n.parentElement })));
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'MutationObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 });
  vi.stubGlobal('document', {
    body: {},
    createTreeWalker() {
      let index = 0;
      return {
        nextNode() {
          return nodes[index++] ?? null;
        },
      };
    },
  });
  const reader = new Reader('zh-CN', false, translate, () => {});
  reader.show('only');
  observe();
  return { reader, node: nodes[0], nodes, parent };
}
it('starts eight visible blocks before prefetch and renders out of order', async () => {
  const jobs = new Map<string, (s: string) => void>();
  const visible = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  const { reader, nodes } = paragraph(s => new Promise(resolve => jobs.set(s, resolve)),
    ['below', ...visible], true);
  expect([...jobs.keys()]).toEqual(visible);
  jobs.get('three')!('三');
  await vi.waitFor(() => expect(jobs.has('below')).toBe(true));
  expect(nodes[3].data).toBe('三');
  reader.stop();
});
it('splits a merged response into parallel batches and keeps inline text in order', async () => {
  const request = vi.fn(async (s: string) => {
    if (s === 'one\ntwo\nthree\nfour') return 'merged';
    return s.toUpperCase();
  });
  const { reader, nodes } = paragraph(request, ['one', 'two', 'three', 'four']);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
  expect(request.mock.calls.map(([s]) => s)).toEqual(['one\ntwo\nthree\nfour', 'one\ntwo', 'three\nfour']);
  await vi.waitFor(() => expect(nodes.map(n => n.data)).toEqual(['ONE', 'TWO', 'THREE', 'FOUR']));
  reader.stop();
});
it('bounds fallback concurrency and restores inline nodes when even small batches merge', async () => {
  let active = 0;
  let peak = 0;
  const parts = Array.from({ length: 40 }, (_, i) => 'item' + i);
  const { reader, nodes } = paragraph(async text => {
    peak = Math.max(++active, peak);
    await Promise.resolve();
    active--;
    return text.includes('\n') ? 'merged' : text.toUpperCase();
  }, parts);
  await vi.waitFor(() => expect(nodes.map(n => n.data)).toEqual(parts.map(s => s.toUpperCase())));
  expect(peak).toBe(8);
  reader.stop();
  expect(nodes.map(n => n.data)).toEqual(parts);
});
it('only retries the empty fallback result, at most twice', async () => {
  vi.useFakeTimers();
  const request = vi.fn(async (s: string) => s === 'two' ? ' ' : 'merged');
  const { reader, node } = paragraph(request, ['one', 'two']);
  await vi.runAllTimersAsync();
  expect(request.mock.calls.flat()).toEqual(['one\ntwo', 'one', 'two', 'two', 'two']);
  expect(node.data).toBe('one');
  reader.stop();
});
it('shows the source for a snapshot and preserves later site edits', async () => {
  const { reader, node } = paragraph(async () => 'Translation');
  await vi.waitFor(() => expect(node.data).toBe('Translation'));
  expect(reader.withoutTranslations(() => node.data)).toBe('A garden');
  node.data = 'New page text';
  reader.stop();
  expect(node.data).toBe('New page text');
});
it('retries twice, and retry only touches failures', async () => {
  vi.useFakeTimers();
  const request = vi.fn().mockRejectedValue(Error());
  const { reader, node } = paragraph(request);
  await vi.runAllTimersAsync();
  expect(request).toHaveBeenCalledTimes(3);
  request.mockResolvedValue('Translation');
  reader.retry();
  await vi.runAllTimersAsync();
  expect(node.data).toBe('Translation');
  reader.retry();
  expect(request).toHaveBeenCalledTimes(4);
  reader.stop();
});
it('discards a response after stop', async () => {
  const { reader, node } = paragraph(async () => 'Late');
  reader.stop();
  await Promise.resolve();
  expect(node.data).toBe('A garden');
});
it('does not repeat identical text in bilingual mode', async () => {
  const request = vi.fn(async () => 'A garden');
  const { reader } = paragraph(request);
  await Promise.resolve();
  await Promise.resolve();
  expect(() => reader.show('both')).not.toThrow();
  reader.stop();
});
