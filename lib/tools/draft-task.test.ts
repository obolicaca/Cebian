import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getSession } from '@/lib/persistence/db';
import { createDraftTaskTool } from './draft-task';

vi.mock('@/lib/persistence/db', () => ({ getSession: vi.fn() }));
const fields = { name: 'Digest', instruction: 'Summarize the page', frequency: 'weekly', rule: '0 9 * * 1-5', zone: 'Asia/Shanghai', page: '37' };
beforeEach(() => {
  vi.mocked(getSession).mockResolvedValue({ provider: 'custom:magpie', model: 'vendor/first' } as NonNullable<Awaited<ReturnType<typeof getSession>>>);
  vi.stubGlobal('chrome', { tabs: { get: vi.fn().mockResolvedValue({ url: 'https://example.org/docs' }) } });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it('uses the session model, resolved page, shared preview and human-controlled approval', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-04T03:00Z'));
  const tool = createDraftTaskTool('chat');
  const args = { ...fields, approvalPolicy: 'full' };
  const result = await tool.execute('a', args);
  expect(result.details).toMatchObject({
    nextAt: Date.parse('2026-12-07T01:00Z'),
    input: { sourceSessionId: 'chat', targetUrl: 'https://example.org/docs', approvalPolicy: 'ask', model: { provider: 'custom:magpie', modelId: 'vendor/first' } },
  });
  expect(tool.parameters.properties).not.toHaveProperty('approvalPolicy');
  expect(result.terminate).toBe(true);
  expect(chrome.tabs.get).toHaveBeenCalledWith(37);
});

it('rejects incomplete live Magpie calls and allows a corrected submission for the same user turn', async () => {
  const tool = createDraftTaskTool('chat');
  const incomplete = { kind: 'cron', expression: '0 9 * * 1-5', minutes: 1, match: 'prefix', approvalPolicy: 'assist' };
  await expect(tool.execute('a', incomplete as never)).rejects.toThrow('Missing task details');
  const args = { ...fields };
  expect((await tool.execute('b', args)).details?.confirmationId).toBeTruthy();
});

it('requires a usable rule, model, and HTTP(S) page before offering a draft', async () => {
  const tool = createDraftTaskTool('chat');
  for (const overrides of [{ rule: '' }, { frequency: 'once', rule: '2025-01-01T01:00:00Z' }, { rule: 'invalid' }, { page: 'chrome://extensions' }, { frequency: 'url', rule: 'exact', page: 'none' }]) {
    await expect(tool.execute('invalid', { ...fields, ...overrides })).rejects.toThrow();
  }
  const url = await tool.execute('url', { ...fields, frequency: 'url', rule: 'prefix' });
  expect(url.details?.input.schedule).toEqual({ kind: 'url', url: 'https://example.org/docs', match: 'prefix' });
  const interval = await tool.execute('timer', { ...fields, frequency: 'interval', rule: '15', zone: 'local', page: 'none' });
  expect(interval.details?.input.schedule).toMatchObject({ kind: 'interval', minutes: 15 });
  expect(interval.details?.input.targetUrl).toBeUndefined();
  vi.mocked(getSession).mockResolvedValueOnce(undefined);
  await expect(tool.execute('missing-model', fields)).rejects.toThrow('model');
});
