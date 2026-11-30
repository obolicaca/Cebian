import { browser, type Browser } from 'wxt/browser';

function isCancelled(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /USER_CANCELL?ED|\bcancell?ed by (?:the )?user\b/i.test(message);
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

export async function saveDownload(url: string, name: string): Promise<boolean> {
  const filename = name.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/[. ]+$/u, '') || 'download';
  try {
    const id = await browser.downloads.download({ url, filename, saveAs: true });
    if (id === undefined) throw new Error('Download did not start');
    await waitForDownload(id);
    return true;
  } catch (error) {
    if (isCancelled(error)) return false;
    throw error;
  }
}

export async function downloadFile(name: string, content: string | Blob | ArrayBuffer, mimeType: string): Promise<boolean> {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  try {
    return await saveDownload(url, name);
  } finally {
    URL.revokeObjectURL(url);
  }
}
