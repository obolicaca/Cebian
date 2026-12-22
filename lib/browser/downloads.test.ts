import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Browser } from 'wxt/browser';
import { downloadFile, sanitizeDownloadFilename, saveDownload } from './downloads';

const api = vi.hoisted(() => ({
  download: vi.fn(),
  search: vi.fn(),
  onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
  onDeterminingFilename: { addListener: vi.fn(), removeListener: vi.fn() },
}));

vi.mock('wxt/browser', () => ({
  browser: {
    downloads: api,
    runtime: { id: 'cebian-ext-id' },
  },
}));

function notify(delta: Browser.downloads.DownloadDelta) {
  api.onChanged.addListener.mock.calls[0][0](delta);
}

function setSaveFilePicker(fn: unknown) {
  if (typeof window === 'undefined') {
    vi.stubGlobal('window', fn === undefined ? {} : { showSaveFilePicker: fn });
    return;
  }
  if (fn === undefined) {
    delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  } else {
    (window as { showSaveFilePicker?: unknown }).showSaveFilePicker = fn;
  }
}

function createMockHandle() {
  const writable = {
    write: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
  };
  const handle = {
    createWritable: vi.fn().mockResolvedValue(writable),
  };
  return { handle, writable };
}

describe('sanitizeDownloadFilename', () => {
  it('preserves regular, Chinese, multi-dot, dotfile, and extensionless filenames', () => {
    expect(sanitizeDownloadFilename('aigo-题材分类详图.html')).toBe('aigo-题材分类详图.html');
    expect(sanitizeDownloadFilename('demo.cebian-skill.zip')).toBe('demo.cebian-skill.zip');
    expect(sanitizeDownloadFilename('.env')).toBe('.env');
    expect(sanitizeDownloadFilename('Makefile')).toBe('Makefile');
  });

  it('replaces illegal or control characters and trims trailing dots and whitespace', () => {
    expect(sanitizeDownloadFilename('  report:v1?/a\\b*<c>|\x00\x7f.md...  ')).toBe('report_v1__a_b__c____.md');
    expect(sanitizeDownloadFilename('notes.txt. ')).toBe('notes.txt');
  });

  it('falls back to download for empty or dot-only names', () => {
    expect(sanitizeDownloadFilename('')).toBe('download');
    expect(sanitizeDownloadFilename('   ')).toBe('download');
    expect(sanitizeDownloadFilename('.')).toBe('download');
    expect(sanitizeDownloadFilename('..')).toBe('download');
    expect(sanitizeDownloadFilename('...')).toBe('download');
  });
});

describe('Save As downloads', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllGlobals();
    setSaveFilePicker(undefined);
    api.download.mockResolvedValue(42);
    api.search.mockResolvedValue([{ state: 'in_progress' }]);
  });

  afterEach(() => {
    setSaveFilePicker(undefined);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('prefers showSaveFilePicker without types and writes normalized Blob content', async () => {
    const { handle, writable } = createMockHandle();
    const picker = vi.fn().mockResolvedValue(handle);
    setSaveFilePicker(picker);

    const saved = await downloadFile('aigo-题材分类详图.html', new Blob(['<h1>ok</h1>']), 'text/html');
    expect(saved).toBe(true);
    expect(picker).toHaveBeenCalledWith({ suggestedName: 'aigo-题材分类详图.html' });
    expect(api.download).not.toHaveBeenCalled();

    const writtenBlob = writable.write.mock.calls[0][0] as Blob;
    expect(writtenBlob).toBeInstanceOf(Blob);
    expect(writtenBlob.type).toBe('text/html');
    expect(await writtenBlob.text()).toBe('<h1>ok</h1>');
    expect(writable.close).toHaveBeenCalledTimes(1);
  });

  it('opens showSaveFilePicker before invoking an async content provider', async () => {
    const order: string[] = [];
    const { handle, writable } = createMockHandle();
    const picker = vi.fn().mockImplementation(async () => {
      order.push('picker');
      return handle;
    });
    setSaveFilePicker(picker);

    const saved = await downloadFile(
      'archive.zip',
      async () => {
        order.push('provider');
        return new Uint8Array([1, 2, 3]);
      },
      'application/zip',
    );
    expect(saved).toBe(true);
    expect(order).toEqual(['picker', 'provider']);
    const writtenBlob = writable.write.mock.calls[0][0] as Blob;
    expect(writtenBlob.type).toBe('application/zip');
    expect(new Uint8Array(await writtenBlob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('returns false without invoking async provider when user cancels showSaveFilePicker', async () => {
    const picker = vi.fn().mockRejectedValue(new DOMException('User cancelled', 'AbortError'));
    const provider = vi.fn();
    setSaveFilePicker(picker);

    await expect(downloadFile('report.md', provider, 'text/markdown')).resolves.toBe(false);
    expect(provider).not.toHaveBeenCalled();
    expect(api.download).not.toHaveBeenCalled();
  });

  it('preserves existing Blob MIME type when mimeType is omitted', async () => {
    const { handle, writable } = createMockHandle();
    setSaveFilePicker(vi.fn().mockResolvedValue(handle));

    await expect(downloadFile('photo.png', new Blob(['png'], { type: 'image/png' }))).resolves.toBe(true);
    const writtenBlob = writable.write.mock.calls[0][0] as Blob;
    expect(writtenBlob.type).toBe('image/png');
  });

  it('rethrows provider errors without opening a writable stream', async () => {
    const { handle } = createMockHandle();
    setSaveFilePicker(vi.fn().mockResolvedValue(handle));

    await expect(
      downloadFile('broken.zip', async () => {
        throw new Error('VFS read failed');
      }, 'application/zip'),
    ).rejects.toThrow('VFS read failed');
    expect(handle.createWritable).not.toHaveBeenCalled();
  });

  it('aborts writable and rethrows when writing to showSaveFilePicker fails', async () => {
    const { handle, writable } = createMockHandle();
    writable.write.mockRejectedValue(new Error('Disk full'));
    setSaveFilePicker(vi.fn().mockResolvedValue(handle));

    await expect(downloadFile('notes.md', '# hi', 'text/markdown')).rejects.toThrow('Disk full');
    expect(writable.abort).toHaveBeenCalledTimes(1);
    expect(writable.close).not.toHaveBeenCalled();
  });

  it('falls back to browser.downloads.download when showSaveFilePicker throws SecurityError', async () => {
    setSaveFilePicker(vi.fn().mockRejectedValue(new DOMException('No user activation', 'SecurityError')));
    api.search.mockResolvedValue([{ state: 'complete' }]);

    await expect(downloadFile('summary.csv', 'a,b\n1,2', 'text/csv')).resolves.toBe(true);
    expect(api.download).toHaveBeenCalledWith(expect.objectContaining({
      filename: 'summary.csv',
      saveAs: true,
    }));
  });

  it('uses showSaveFilePicker for blob: and data: URLs in saveDownload, but browser.downloads for remote URLs', async () => {
    const { handle, writable } = createMockHandle();
    const picker = vi.fn().mockResolvedValue(handle);
    setSaveFilePicker(picker);

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(saveDownload('blob:chrome-extension://abc/f67399a3-uuid', 'chart.png')).resolves.toBe(true);
    expect(picker).toHaveBeenCalledWith({ suggestedName: 'chart.png' });
    expect(fetchMock).toHaveBeenCalledWith('blob:chrome-extension://abc/f67399a3-uuid');
    expect(writable.close).toHaveBeenCalledTimes(1);
    expect(api.download).not.toHaveBeenCalled();

    await expect(saveDownload('data:image/png;base64,AA==', 'inline.png')).resolves.toBe(true);
    expect(picker).toHaveBeenCalledWith({ suggestedName: 'inline.png' });
    expect(fetchMock).toHaveBeenCalledWith('data:image/png;base64,AA==');
    expect(writable.close).toHaveBeenCalledTimes(2);
    expect(api.download).not.toHaveBeenCalled();

    api.search.mockResolvedValue([{ state: 'complete' }]);
    await expect(saveDownload('https://example.com/releases/cebian.zip', 'cebian.zip')).resolves.toBe(true);
    expect(picker).toHaveBeenCalledTimes(2);
    expect(api.download).toHaveBeenCalledWith({
      url: 'https://example.com/releases/cebian.zip',
      filename: 'cebian.zip',
      saveAs: true,
    });
  });

  it('reinforces filename via onDeterminingFilename for Cebian downloads and cleans up listener', async () => {
    const url = 'data:image/png;base64,AA==';
    api.download.mockImplementation(async () => {
      const listener = api.onDeterminingFilename.addListener.mock.calls[0][0];
      const ownSuggest = vi.fn();
      listener({ url, byExtensionId: 'cebian-ext-id' }, ownSuggest);
      expect(ownSuggest).toHaveBeenCalledWith({ filename: 'capture.png' });

      const otherSuggest = vi.fn();
      listener({ url: 'https://other.example/file.zip', byExtensionId: 'other-ext' }, otherSuggest);
      expect(otherSuggest).not.toHaveBeenCalled();
      return 42;
    });
    api.search.mockResolvedValue([{ state: 'complete' }]);

    await expect(saveDownload(url, 'capture.png')).resolves.toBe(true);
    expect(api.onDeterminingFilename.removeListener).toHaveBeenCalledWith(
      api.onDeterminingFilename.addListener.mock.calls[0][0],
    );
  });

  it('always asks for a path and handles an already completed download when picker is unavailable', async () => {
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
