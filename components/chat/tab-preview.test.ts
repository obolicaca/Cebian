import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabReference } from '@/lib/agent/tab-references';
import { openTabReference } from './tab-preview';

const url = 'https://example.test/guide?chapter=1';
const reference: TabReference = { id: 'ref', tabId: 12, title: 'Guide', url };
const tab = { id: 12, windowId: 24, url };
const extensionId = 'cebian-test-id';
const vfsUrl = `chrome-extension://${extensionId}/vfs.html#${encodeURIComponent('/workspaces/s/notes.md')}`;
const vfsTab = { id: 12, windowId: 24, url: vfsUrl };
const get = vi.fn();
const update = vi.fn();
const create = vi.fn();
const focusWindow = vi.fn();

beforeEach(() => {
  get.mockReset().mockResolvedValue(tab);
  update.mockReset().mockResolvedValue(tab);
  create.mockReset().mockResolvedValue({});
  focusWindow.mockReset().mockResolvedValue({});
  vi.stubGlobal('chrome', {
    tabs: { get, update, create, remove: vi.fn().mockResolvedValue(undefined) },
    windows: { update: focusWindow },
    runtime: { id: extensionId, getURL: (path: string) => `chrome-extension://${extensionId}/${path.replace(/^\//u, '')}` },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('openTabReference', () => {
  it('activates the original tab and focuses its window if the URL still matches', async () => {
    await openTabReference(reference);
    expect(update).toHaveBeenCalledWith(12, { active: true });
    expect(focusWindow).toHaveBeenCalledWith(24, { focused: true });
    expect(create).not.toHaveBeenCalled();
  });

  it('opens the original URL in a new tab if the source navigated', async () => {
    get.mockResolvedValue({ ...tab, url: 'https://example.test/other' });
    await openTabReference(reference);
    expect(update).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith({ url });
  });

  it('opens the original URL if the tab closed before activation', async () => {
    update.mockRejectedValue(new Error('Tab closed'));
    await openTabReference(reference);
    expect(create).toHaveBeenCalledWith({ url });
  });

  it('does not open unsafe protocols', async () => {
    await openTabReference({ ...reference, url: 'javascript:alert(1)' });
    expect(get).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('activates the original VFS tab when the URL still matches', async () => {
    get.mockResolvedValue(vfsTab);
    update.mockResolvedValue(vfsTab);
    await openTabReference({ ...reference, url: vfsUrl });
    expect(update).toHaveBeenCalledWith(12, { active: true });
    expect(focusWindow).toHaveBeenCalledWith(24, { focused: true });
    expect(create).not.toHaveBeenCalled();
  });

  it('opens a VFS reference through the extension-tab flow when the source navigated', async () => {
    get.mockResolvedValue({ ...vfsTab, url: 'https://example.test/other' });
    create.mockResolvedValue({ id: 31 });
    update.mockResolvedValue({ id: 31, url: vfsUrl });
    await openTabReference({ ...reference, url: vfsUrl });
    expect(create).toHaveBeenCalledWith({ active: false });
    expect(update).toHaveBeenCalledWith(31, { url: vfsUrl, active: true });
  });

  it('does not open another extension\'s page', async () => {
    await openTabReference({ ...reference, url: `chrome-extension://other-extension/vfs.html#${encodeURIComponent('/a.md')}` });
    expect(get).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});
