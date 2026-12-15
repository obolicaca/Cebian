import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { taskActivity } from '@/lib/agent/task-activity';
import { trackPageTool } from './track-page-tool';
import { readPageTool } from './read-page';

it('tracks only the executing tab even when two tabs share a URL', async () => {
  vi.stubGlobal('chrome', { tabs: { get: async (id: number) => ({ id, url: 'https://example.org/' }) } });
  const run = taskActivity.start('session');
  try {
    const tool = trackPageTool('session', {
      ...readPageTool,
      async execute() {
        expect(taskActivity.snapshot()[0].tabs).toEqual([9]);
        return { content: [], details: {} };
      },
    });
    await trackPageTool('session', { ...readPageTool, execute: async () => ({ content: [], details: {} }) })
      .execute('previous', { tabId: 8 });
    await tool.execute('read', { tabId: 9 });
  } finally {
    run.end();
    vi.unstubAllGlobals();
  }
});
