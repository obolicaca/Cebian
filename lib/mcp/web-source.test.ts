import { afterEach, expect, it, vi } from 'vitest';
import { callWebMcp } from './web-source';
import { getBrowserMcpConfig } from './browser-source-store';

vi.mock('./browser-source-store', () => ({ getBrowserMcpConfig: vi.fn() }));

const target = { tabId: 7, windowId: 2, origin: 'https://example.test', documentId: 'first' };

afterEach(() => vi.unstubAllGlobals());

it('honors a grant revoked while the browser is resolving the page', async () => {
  const executeScript = vi.fn();
  let enabled = true;
  vi.mocked(getBrowserMcpConfig).mockImplementation(async () => ({
    extensions: {},
    web: { enabled, origins: [target.origin] },
  }));
  vi.stubGlobal('chrome', {
    webNavigation: { getFrame: async () => ({ url: target.origin, documentId: target.documentId }) },
    tabs: { query: async () => { enabled = false; return [{ id: target.tabId }]; } },
    scripting: { executeScript },
  });
  await expect(callWebMcp(target, 'token', {})).rejects.toThrow('no longer authorized');
  expect(executeScript).not.toHaveBeenCalled();
});

it('rejects a same-origin navigation before dispatching to the replacement document', async () => {
  const executeScript = vi.fn();
  vi.mocked(getBrowserMcpConfig).mockResolvedValue({
    extensions: {},
    web: { enabled: true, origins: [target.origin] },
  });
  vi.stubGlobal('chrome', {
    webNavigation: { getFrame: async () => ({ url: target.origin, documentId: 'second' }) },
    tabs: { query: async () => [{ id: target.tabId }] },
    scripting: { executeScript },
  });
  await expect(callWebMcp(target, 'token', {})).rejects.toThrow('page changed');
  expect(executeScript).not.toHaveBeenCalled();
});
