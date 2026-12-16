import { expect, it, vi } from 'vitest';
import { TranslationQueue } from './translation-queue';

it('drops stale work before dispatch, but keeps work shared by another live node', async () => {
  const send = vi.fn(async (texts: string[]) => texts);
  const queue = new TranslationQueue('chat', send);
  let current = true;
  const removed = queue.translate('removed', () => current);
  const shared = queue.translate('shared', () => current);
  const live = queue.translate('shared');
  current = false;
  await expect(removed).rejects.toThrow('cancelled');
  expect(await Promise.all([shared, live])).toEqual(['shared', 'shared']);
  expect(send.mock.calls[0][0]).toEqual(['shared']);
});

it('releases cached text before an uncached neighbor is throttled', async () => {
  const queue = new TranslationQueue('microsoft', async (_items, _signal, ready) => {
    ready(['立即显示', null]);
    throw Error('quota');
  });
  const one = queue.translate('cached');
  const two = queue.translate('missing');
  await expect(one).resolves.toEqual('立即显示');
  await expect(two).rejects.toThrow('quota');
});

it('groups 96 different paragraphs into three concurrent requests and shares repeated fragments', async () => {
  const requests: string[][] = [];
  const complete: (() => void)[] = [];
  const queue = new TranslationQueue('microsoft', (texts) => new Promise((resolve) => {
    requests.push(texts);
    complete.push(() => resolve(texts.map((t) => '译' + t)));
  }));
  const paragraphs = Array.from({ length: 96 }, (_, i) => 'source ' + i);
  const all = Promise.all([...paragraphs, 'source 95\nsource 1'].map(t => queue.translate(t)));
  await vi.waitFor(() => expect(requests.map(g => g.length)).toEqual([32, 32, 32]));
  complete.reverse().forEach(finish => finish());
  expect(await all).toEqual([...paragraphs.map(t => '译' + t), '译source 95\n译source 1']);
});

it('strips embedded newlines from partial cache hits so multi-segment line counts stay aligned', async () => {
  const queue = new TranslationQueue('chat', async (_items, _signal, ready) => {
    ready(['第一行\n第二行', null]);
    return ['第一行\n第二行', '第三行'];
  });
  await expect(queue.translate('a\nb')).resolves.toBe('第一行 第二行\n第三行');
});
