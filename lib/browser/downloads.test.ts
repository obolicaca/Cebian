import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Browser } from 'wxt/browser';
import { downloadFile, saveDownload } from './downloads';

const api = vi.hoisted(() => ({
  download: vi.fn(),
  search: vi.fn(),
  onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
}));
vi.mock('wxt/browser', () => ({ browser: { downloads: api } }));

function notify(delta: Browser.downloads.DownloadDelta) {
  api.onChanged.addListener.mock.calls[0][0](delta);
}

describe('Save As downloads', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    api.download.mockResolvedValue(42);
    api.search.mockResolvedValue([{ state: 'in_progress' }]);
  });

  afterEach(() => vi.restoreAllMocks());

  it('always asks for a path and handles an already completed download', async () => {
    api.search.mockResolvedValue([{ state: 'complete' }]);
    const url = 'data:image/png;base64,AA==';
    await expect(saveDownload(url, 'capture.png')).resolves.toBe(true);
    expect(api.download).toHaveBeenCalledWith({ url, filename: 'capture.png', saveAs: true });
    expect(api.onChanged.removeListener).toHaveBeenCalledWith(api.onChanged.addListener.mock.calls[0][0]);
  });

  it('keeps generated data available while the save dialog and transfer are pending', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const result = downloadFile('project.zip', new Blob(['data']), 'application/zip');
    await vi.waitFor(() => expect(api.search).toHaveBeenCalledWith({ id: 42 }));
    expect(revoke).not.toHaveBeenCalled();
    notify({ id: 4, state: { current: 'complete' } });
    expect(revoke).not.toHaveBeenCalled();
    notify({ id: 42, state: { current: 'complete' } });
    await expect(result).resolves.toBe(true);
    expect(revoke).toHaveBeenCalledWith(api.download.mock.calls[0][0].url);
  });

  it('distinguishes user cancellation from an interrupted download', async () => {
    const cancelled = saveDownload('data:,test', 'test.txt');
    await vi.waitFor(() => expect(api.search).toHaveBeenCalledWith({ id: 42 }));
    notify({ id: 42, state: { current: 'interrupted' }, error: { current: 'USER_CANCELED' } });
    await expect(cancelled).resolves.toBe(false);

    api.search.mockResolvedValue([{ state: 'interrupted', error: 'FILE_ACCESS_DENIED' }]);
    await expect(saveDownload('data:,test', 'test.txt')).rejects.toThrow('FILE_ACCESS_DENIED');
  });

  it('treats cancellation before a download ID is assigned as a normal outcome', async () => {
    api.download.mockRejectedValue(new Error('Download canceled by the user'));
    await expect(saveDownload('data:,test', 'test.txt')).resolves.toBe(false);
    expect(api.search).not.toHaveBeenCalled();
  });
});
