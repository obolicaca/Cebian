import { browser, type Browser } from 'wxt/browser';

type DownloadContent = string | Blob | ArrayBuffer | Uint8Array;
type DownloadContentSource = DownloadContent | (() => Promise<DownloadContent>);

type SaveFilePickerFn = (options?: {
  suggestedName?: string;
}) => Promise<FileSystemFileHandle>;

type SavePickerWindow = typeof globalThis & {
  showSaveFilePicker?: SaveFilePickerFn;
};

type PickerOutcome = 'saved' | 'cancelled' | 'fallback';

function errorName(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = (error as { name?: unknown }).name;
    return typeof name === 'string' ? name : undefined;
  }
  return undefined;
}

function isCancelled(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /USER_CANCELL?ED|\bcancell?ed by (?:the )?user\b/i.test(message);
}

function isLocalUrl(url: string): boolean {
  return /^(?:blob|data):/i.test(url);
}

function sanitizeDownloadFilename(name: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/u, '');
  return cleaned || 'download';
}

function toBlob(content: DownloadContent, mimeType?: string): Blob {
  if (content instanceof Blob) {
    if (mimeType && content.type !== mimeType) {
      return content.slice(0, content.size, mimeType);
    }
    return content;
  }
  return new Blob([content as BlobPart], { type: mimeType || 'application/octet-stream' });
}

async function resolveContent(source: DownloadContentSource): Promise<DownloadContent> {
  return typeof source === 'function' ? await source() : source;
}

function getSaveFilePicker(): SaveFilePickerFn | undefined {
  if (typeof window === 'undefined') return undefined;
  const picker = (window as SavePickerWindow).showSaveFilePicker;
  return typeof picker === 'function' ? picker.bind(window) : undefined;
}

/** 优先使用原生 File System Access API 保存，绕开 Chromium/Vivaldi 在 blob: URL
 *  上触发的 UUID 文件名回退；不传 types 以免 macOS NSSavePanel 强行改写扩展名。 */
async function saveWithPicker(
  filename: string,
  resolveBlob: () => Promise<Blob>,
): Promise<PickerOutcome> {
  const picker = getSaveFilePicker();
  if (!picker) return 'fallback';

  let handle: FileSystemFileHandle;
  try {
    handle = await picker({ suggestedName: filename });
  } catch (error) {
    const name = errorName(error);
    if (name === 'AbortError') return 'cancelled';
    if (name === 'SecurityError') return 'fallback';
    throw error;
  }

  let writable: FileSystemWritableFileStream | undefined;
  try {
    const blob = await resolveBlob();
    writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    return 'saved';
  } catch (error) {
    if (writable) await writable.abort().catch(() => {});
    throw error;
  }
}

function waitForDownload(id: number): Promise<void> {
  return new Promise((resolve, reject) => {
    function finish(error?: unknown) {
      browser.downloads.onChanged.removeListener(onChanged);
      if (error === undefined) resolve();
      else reject(error);
    }

    function update(state: string | undefined, error: string | undefined) {
      if (state === 'complete') finish();
      else if (state === 'interrupted') finish(new Error(error || 'Download interrupted'));
    }

    function onChanged(delta: Browser.downloads.DownloadDelta) {
      if (delta.id === id) update(delta.state?.current, delta.error?.current);
    }

    browser.downloads.onChanged.addListener(onChanged);
    // 下载可能在订阅之前完成，订阅后再补读一次状态。
    void browser.downloads.search({ id }).then(([item]) => {
      if (item) update(item.state, item.error);
      else finish(new Error('Download not found'));
    }, finish);
  });
}

async function saveViaBrowserDownloads(url: string, filename: string): Promise<boolean> {
  const determiningFilename = browser.downloads.onDeterminingFilename;
  let onDeterminingFilename:
    | ((
        item: Browser.downloads.DownloadItem,
        suggest: (suggestion?: Browser.downloads.FilenameSuggestion) => void,
      ) => void)
    | undefined;

  if (determiningFilename) {
    onDeterminingFilename = (item, suggest) => {
      const runtimeId = browser.runtime?.id;
      if (item.url === url && (!runtimeId || !item.byExtensionId || item.byExtensionId === runtimeId)) {
        suggest({ filename });
      }
    };
    determiningFilename.addListener(onDeterminingFilename);
  }

  try {
    const id = await browser.downloads.download({ url, filename, saveAs: true });
    if (id === undefined) throw new Error('Download did not start');
    await waitForDownload(id);
    return true;
  } catch (error) {
    if (isCancelled(error)) return false;
    throw error;
  } finally {
    if (determiningFilename && onDeterminingFilename) {
      determiningFilename.removeListener(onDeterminingFilename);
    }
  }
}

async function saveDownload(url: string, name: string): Promise<boolean> {
  const filename = sanitizeDownloadFilename(name);
  if (isLocalUrl(url)) {
    const outcome = await saveWithPicker(filename, async () => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Failed to read download source: ${response.status}`);
      return await response.blob();
    });
    if (outcome === 'saved') return true;
    if (outcome === 'cancelled') return false;
  }
  return await saveViaBrowserDownloads(url, filename);
}

async function downloadFile(
  name: string,
  content: DownloadContentSource,
  mimeType?: string,
): Promise<boolean> {
  const filename = sanitizeDownloadFilename(name);
  const resolveBlob = async () => toBlob(await resolveContent(content), mimeType);
  const outcome = await saveWithPicker(filename, resolveBlob);
  if (outcome === 'saved') return true;
  if (outcome === 'cancelled') return false;

  const blob = await resolveBlob();
  const url = URL.createObjectURL(blob);
  try {
    return await saveViaBrowserDownloads(url, filename);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export type { DownloadContent, DownloadContentSource };
export { downloadFile, sanitizeDownloadFilename, saveDownload };
