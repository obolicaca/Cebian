import type { Attachment } from '@/lib/agent/attachments';
import { openExtensionTab } from '@/lib/browser/tab-actions';
import { t } from '@/lib/i18n';
import { fileOutputHash } from '@/lib/tools/file-output';
import { resolveLibraryOriginal } from './library-import';

let preview: { id: number; url: string } | undefined;

async function navigate(path: string) {
  const url = chrome.runtime.getURL('/vfs.html') + fileOutputHash(path);
  const { id: windowId } = await chrome.windows.getCurrent();
  const tab = preview && await chrome.tabs.get(preview.id).catch(() => undefined);
  if (preview && tab && windowId !== undefined && tab.windowId === windowId
    && tab.url === preview.url && (!tab.pendingUrl || tab.pendingUrl === preview.url)) {
    try {
      if (preview.url === url) await chrome.tabs.reload(preview.id);
      await chrome.tabs.update(preview.id, preview.url === url ? { active: true } : { active: true, url });
      preview.url = url;
      return;
    } catch {
      // 查询与激活之间标签可能已关闭。
    }
  }
  preview = { id: await openExtensionTab(url, { windowId }), url };
}

// 串行更新本入口持有的标签，跳过等待期间已被后续点击替代的请求。
let pending = Promise.resolve();
let latest = 0;

function openLibraryOriginal(attachment: Attachment) {
  const request = ++latest;
  const opening = pending.then(async () => {
    if (request !== latest) return;
    const path = await resolveLibraryOriginal(attachment);
    if (!path || request !== latest) return;
    await navigate(path).catch(() => { throw Error(t('errors.openTabFailed')); });
  }).catch(error => {
    if (request === latest) throw error;
  });
  pending = opening.catch(() => undefined);
  return opening;
}

export { openLibraryOriginal };
