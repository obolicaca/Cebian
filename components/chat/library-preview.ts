import { canPreviewLocalAttachment, isLocalFile, readAttachmentFile, readAttachmentFolder } from '@/lib/agent/attachment-file';
import { shareAttachmentPreview } from '@/lib/ui/attachment-preview';
import type { Attachment } from '@/lib/agent/attachments';
import { skillDirectoryName } from '@/lib/ai-config/selected-skills';
import { openExtensionTab } from '@/lib/browser/tab-actions';
import { t } from '@/lib/i18n';
import { vfs } from '@/lib/persistence/vfs';
import { CEBIAN_PROMPTS_DIR } from '@/lib/persistence/vfs-paths';
import { fileOutputHash } from '@/lib/tools/file-output';
import { resolveLibraryOriginal } from './library-import';

let preview: { id: number; url: string } | undefined;

async function navigate(hash: string, active: () => boolean) {
  const url = chrome.runtime.getURL('/vfs.html') + hash;
  const { id: windowId } = await chrome.windows.getCurrent();
  const tab = preview && await chrome.tabs.get(preview.id).catch(() => undefined);
  if (!active()) return;
  if (preview && tab && windowId !== undefined && tab.windowId === windowId
    && (tab.pendingUrl || tab.url) === preview.url) {
    try {
      if (preview.url === url && !tab.pendingUrl) await chrome.tabs.reload(preview.id);
      await chrome.tabs.update(preview.id, preview.url === url ? { active: true } : { active: true, url });
      preview.url = url;
      return preview.id;
    } catch {
      // 查询与激活之间标签可能已关闭。
    }
  }
  if (!active()) return;
  preview = { id: await openExtensionTab(url, { windowId }), url };
  return preview.id;
}

// 串行更新本入口持有的标签，跳过等待期间已被后续点击替代的请求。
let pending = Promise.resolve();
let latest = 0;

function openPreview(resolveHash: () => Promise<string | undefined>, signal?: AbortSignal) {
  const request = ++latest;
  const active = () => request === latest && !signal?.aborted;
  const opening = pending.then(async () => {
    if (!active()) return;
    const hash = await resolveHash();
    if (!hash || !active()) return;
    return navigate(hash, active).catch(() => { throw Error(t('errors.openTabFailed')); });
  }).catch(error => {
    if (active()) throw error;
    return undefined;
  });
  pending = opening.then(() => {}, () => {});
  return opening;
}

function openOriginal(resolvePath: () => Promise<string | undefined>) {
  return openPreview(async () => {
    const path = await resolvePath();
    return path && fileOutputHash(path);
  });
}

function createAttachmentPreviews(getAttachments: () => readonly Attachment[]) {
  const owners = new Map<Attachment, AbortController>();
  function remove(attachments: readonly Attachment[]) {
    for (const attachment of attachments) {
      owners.get(attachment)?.abort();
      owners.delete(attachment);
    }
  }
  function sync() {
    remove([...owners.keys()].filter(attachment => !getAttachments().includes(attachment)));
  }
  function clear() {
    remove([...owners.keys()]);
  }
  async function open(attachment: Attachment) {
    if (!canPreviewLocalAttachment(attachment) || !getAttachments().includes(attachment)) return;
    remove([attachment]);
    const owner = new AbortController();
    owners.set(attachment, owner);
    const read = async () => {
      if (!getAttachments().includes(attachment)) throw Error('Attachment unavailable');
      const snapshot = isLocalFile(attachment)
        ? await readAttachmentFile(attachment)
        : { folder: await readAttachmentFolder(attachment) };
      if (!getAttachments().includes(attachment)) throw Error('Attachment unavailable');
      return snapshot;
    };
    await shareAttachmentPreview(id => openPreview(async () => `#attachment=${id}`, owner.signal), read, owner.signal);
  }
  return { open, sync, remove, clear };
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

export { createAttachmentPreviews, openLibraryOriginal, openSkillOriginal, openPromptOriginal };
