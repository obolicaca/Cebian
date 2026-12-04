import { afterEach, expect, it, vi } from 'vitest';
import { getSession } from '@/lib/persistence/db';
import { createDraftTaskTool } from './draft-task';

vi.mock('@/lib/persistence/db', () => ({ getSession: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

it('snapshots the originating conversation model and the actual referenced page', async () => {
  const get = vi.fn().mockResolvedValue({ url: 'https://example.org/docs?lang=en' });
  vi.stubGlobal('chrome', { tabs: { get } });
  const session = { id: 'chat', provider: 'custom:magpie', model: 'vendor/first' };
  vi.mocked(getSession).mockImplementation(async () => ({ ...session } as Awaited<ReturnType<typeof getSession>>));
  const tool = createDraftTaskTool('chat');
  const first = await tool.execute('call-1', { sourceTabId: 37, kind: 'url', match: 'prefix' });
  session.model = 'vendor/second';
  const second = await tool.execute('call-2', { instruction: 'Write a poem' });
  expect(getSession).toHaveBeenCalledWith('chat');
  expect(get).toHaveBeenCalledExactlyOnceWith(37);
  expect(first.details.input).toMatchObject({
    targetUrl: 'https://example.org/docs?lang=en',
    model: { provider: 'custom:magpie', modelId: 'vendor/first' },
    schedule: { kind: 'url', url: 'https://example.org/docs?lang=en', match: 'prefix' },
  });
  expect(second.details.input).toEqual({
    sourceSessionId: 'chat', instruction: 'Write a poem', approvalPolicy: 'ask', model: { provider: 'custom:magpie', modelId: 'vendor/second' },
  });
  expect(second.details.confirmationId).not.toBe(first.details.confirmationId);
});

it('validates supplied schedules and previews them in the selected zone', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-04T03:00Z'));
  try {
    const tool = createDraftTaskTool('chat');
    const args = { kind: 'weekly', expression: '0 9 * * 1-5', zone: 'Asia/Shanghai' } as const;
    expect((await tool.execute('1', args)).details.nextAt).toBe(Date.parse('2026-12-07T01:00Z'));
    await expect(tool.execute('2', { ...args, expression: 'invalid' })).rejects.toThrow();
    await expect(tool.execute('3', { kind: 'once', when: '2025-01-01T01:00:00Z' })).rejects.toThrow();
    const partial = (await tool.execute('4', { kind: 'weekly', zone: 'Asia/Tokyo' })).details;
    expect(partial.input.schedule).toBeUndefined();
    expect(partial.scheduleHint).toMatchObject({ kind: 'weekly', zone: 'Asia/Tokyo' });
  } finally { vi.restoreAllMocks(); }
});

it('requests a usable page when the referenced tab cannot supply one', async () => {
  const get = vi.fn().mockResolvedValue({}).mockResolvedValueOnce({ url: 'chrome://extensions' });
  vi.stubGlobal('chrome', { tabs: { get } });
  const tool = createDraftTaskTool('chat');
  await expect(tool.execute('a', { sourceTabId: 20 })).rejects.toThrow('HTTP');
  await expect(tool.execute('b', { sourceTabId: 20 })).rejects.toThrow('Ask for the page URL');
});
