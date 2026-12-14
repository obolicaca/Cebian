import type { Attachment } from '@/lib/agent/attachments';
import { skillDirectoryName } from '@/lib/ai-config/selected-skills';
import { openExtensionTab } from '@/lib/browser/tab-actions';
import { t } from '@/lib/i18n';
import { vfs } from '@/lib/persistence/vfs';
import { CEBIAN_PROMPTS_DIR } from '@/lib/persistence/vfs-paths';
import { fileOutputHash } from '@/lib/tools/file-output';
import { resolveLibraryOriginal } from './library-import';

let preview: { id: number; url: string } | undefined;

async function navigate(path: string) {
  const url = chrome.runtime.getURL('/vfs.html') + fileOutputHash(path);
  const { id: windowId } = await chrome.windows.getCurrent();
  const tab = preview && await chrome.tabs.get(preview.id).catch(() => undefined);
  if (preview && tab && windowId !== undefined && tab.windowId === windowId
    && (tab.pendingUrl || tab.url) === preview.url) {
    try {
      if (preview.url === url && !tab.pendingUrl) await chrome.tabs.reload(preview.id);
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

function openOriginal(resolvePath: () => Promise<string | undefined>) {
  const request = ++latest;
  const opening = pending.then(async () => {
    if (request !== latest) return;
    const path = await resolvePath();
    if (!path || request !== latest) return;
    await navigate(path).catch(() => { throw Error(t('errors.openTabFailed')); });
  }).catch(error => {
    if (request === latest) throw error;
  });
  pending = opening.catch(() => undefined);
  return opening;
}

function openLibraryOriginal(attachment: Attachment) {
  return openOriginal(() => resolveLibraryOriginal(attachment));
}

function openReferenceFile(filePath?: string) {
  return openOriginal(async () => {
    if (!filePath) throw Error(t('chat.composer.originalUnavailable'));
    const stat = await vfs.identifyDirectory(filePath.slice(0, filePath.lastIndexOf('/')))
      .then(() => vfs.lstat(filePath)).catch(() => undefined);
    if (!stat?.isFile()) throw Error(t('chat.composer.originalUnavailable'));
    return filePath;
  });
}

function openSkillOriginal(filePath: string) {
  return openReferenceFile(skillDirectoryName(filePath) ? filePath : undefined);
}

function openPromptOriginal(filePath?: string) {
  const name = typeof filePath === 'string' ? filePath.split('/').pop() : undefined;
  return openReferenceFile(name?.endsWith('.md') && filePath === `${CEBIAN_PROMPTS_DIR}/${name}` ? filePath : undefined);
}

export { openLibraryOriginal, openSkillOriginal, openPromptOriginal };
