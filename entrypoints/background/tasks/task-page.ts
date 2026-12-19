import { taskDb } from '@/lib/persistence/task-db';
import { t } from '@/lib/i18n';
import { matchesTaskUrl } from '@/lib/tasks/schedule';
import { findTabReferences, tabReferenceToken } from '@/lib/agent/tab-references';
import { isVfsPageUrl } from '@/lib/persistence/vfs-paths';
import type { Attachment, ElementAttachment } from '@/lib/agent/attachments';
import type { Task, TaskRun } from '@/lib/tasks/types';
import { snapshotTabReferences } from '../agent/tab-references';

function identity(value: string) {
  return (URL.canParse(value) ? new URL(value).href : value).split('#')[0];
}
const temporaryTabs = new Set<number>();
const pageUnavailable = () => new Error(t('chat.scheduledTasks.pageUnavailable'));
const elementUnavailable = () => new Error(t('chat.scheduledTasks.elementUnavailable'));

// 先检查内存中的所有权，再确认查询 IndexedDB 期间没有被别的任务占用。
async function canBorrow(tabId: number) {
  return !temporaryTabs.has(tabId)
    && !(await taskDb.navigation.get(tabId))?.suppressed
    && !temporaryTabs.has(tabId);
}

function ownPage(tabId: number, url: string) {
  const target = identity(url);
  let takenOver = false;
  let closed = false;
  let reachedTarget = false;
  temporaryTabs.add(tabId);

  const onActivated = (info: { tabId: number }) => {
    if (info.tabId === tabId) takenOver = true;
  };
  const onUpdated = (id: number, change: chrome.tabs.OnUpdatedInfo) => {
    if (id !== tabId) return;
    if (change.pinned) takenOver = true;
    if (!change.url) return;
    if (identity(change.url) === target) reachedTarget = true;
    else if (reachedTarget && !change.url.startsWith('chrome-error:')) takenOver = true;
  };
  const onRemoved = (id: number) => {
    if (id === tabId) closed = true;
  };
  chrome.tabs.onActivated.addListener(onActivated);
  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);

  async function release() {
    try {
      const tab = closed ? undefined : await chrome.tabs.get(tabId).catch(() => undefined);
      if (tab && !closed) {
        const stillOwned = !takenOver && !tab.active && !tab.pinned
          && [tab.url, tab.pendingUrl].every(url =>
            !url || url === 'about:blank' || url.startsWith('chrome-error:') || identity(url) === target);
        if (stillOwned) {
          try {
            await chrome.tabs.remove(tabId);
            closed = true;
          } catch (error) {
            if (!closed) console.warn('[Task page] Failed to close temporary tab', error);
          }
        }
        if (!closed && tab.url) {
          const current = new URL(tab.url);
          // 关闭事件可能已删除记录，update 不会重建它。URL 格式与调度器一致。
          await taskDb.navigation.update(tabId, { url: current.origin + current.pathname, suppressed: false });
          if (!closed) return;
        }
      }
      await taskDb.navigation.delete(tabId);
    } finally {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      temporaryTabs.delete(tabId);
    }
  }

  return {
    async navigate() {
      await taskDb.navigation.put({ tabId, url, suppressed: true });
      if (closed || takenOver) throw pageUnavailable();
      await chrome.tabs.update(tabId, { url });
    },
    markLoaded() { reachedTarget = true; },
    release,
  };
}

async function resolvePage(url: string, requiredTabId?: number) {
  let tabId = requiredTabId;
  let owned: ReturnType<typeof ownPage> | undefined;
  if (tabId === undefined) {
    for (const tab of await chrome.tabs.query({})) {
      if (tab.id !== undefined && !tab.incognito && tab.url && identity(tab.url) === identity(url)
        && await canBorrow(tab.id)) {
        tabId = tab.id;
        break;
      }
    }
    if (tabId === undefined) {
      const blank = await chrome.tabs.create({ active: false, url: 'about:blank' });
      if (blank.id === undefined) throw pageUnavailable();
      tabId = blank.id;
      owned = ownPage(tabId, url);
    }
  } else if (!await canBorrow(tabId)) {
    throw pageUnavailable();
  }

  try {
    let navigationStarted = false;
    let retriedUnloadedBlank = false;
    const deadline = Date.now() + 25000;
    do {
      const current = await chrome.tabs.get(tabId);
      if (current.incognito) break;
      if (owned && !navigationStarted) {
        // Chrome can return from create() before about:blank commits. Its late
        // commit can supersede an immediate update() to the task URL.
        if (current.active || current.pinned || (current.url && current.url !== 'about:blank')) break;
        if (!current.pendingUrl && (current.status === 'complete' || current.status === 'unloaded')) {
          await owned.navigate();
          navigationStarted = true;
          continue;
        }
      } else if (owned && !retriedUnloadedBlank && current.status === 'unloaded'
        && current.url === 'about:blank' && !current.pendingUrl && !current.active && !current.pinned) {
        retriedUnloadedBlank = true;
        await owned.navigate();
        continue;
      } else if (current.status === 'complete' && !current.pendingUrl && current.url) {
        if (identity(current.url) === identity(url)) {
          const main = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
          if (!main || main.errorOccurred || identity(main.url) !== identity(url)) break;
          owned?.markLoaded();
          return { tabId, url: current.url, title: current.title ?? url, windowId: current.windowId, owned };
        }
        if (!owned || current.url !== 'about:blank') break;
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    throw pageUnavailable();
  } catch (error) {
    await owned?.release().catch(logReleaseError);
    throw error;
  }
}

function logReleaseError(error: unknown) {
  console.warn('[Task page] Failed to release temporary tab', error);
}

async function bindElement(attachment: ElementAttachment, page: Awaited<ReturnType<typeof resolvePage>>) {
  const { tabId, url, windowId } = page;
  const currentFrames = async () => (await chrome.webNavigation.getAllFrames({ tabId }) ?? [])
    .filter(frame => frame.documentLifecycle === 'active' && !frame.errorOccurred);
  try {
    const frames = await currentFrames();
    const main = frames.find(frame => frame.frameId === 0);
    if (!main?.documentId || identity(main.url) !== identity(url)) throw elementUnavailable();

    let frame = main;
    if (attachment.frameId) {
      if (!attachment.frameUrl) throw elementUnavailable();
      // frameId 只在当时的标签页有效，同 URL 的多个子框架无法安全区分。
      const matches = frames.filter(frame => frame.frameId !== 0 && frame.url === attachment.frameUrl);
      if (matches.length !== 1) throw elementUnavailable();
      [frame] = matches;
    }
    if (!frame.documentId || (attachment.frameUrl && frame.url !== attachment.frameUrl)) {
      throw elementUnavailable();
    }
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [frame.documentId] },
      func: (selector: string, sourceUrl: string) => {
        if (location.href !== sourceUrl) return null;
        const element = document.querySelector(selector);
        return element ? {
          textContent: (element.textContent ?? '').trim().slice(0, 200),
          attributes: Object.fromEntries(Array.from(element.attributes, attribute => [attribute.name, attribute.value])),
        } : null;
      },
      args: [attachment.selector, frame.url],
    });
    if (!injection?.result || injection.frameId !== frame.frameId || injection.documentId !== frame.documentId) {
      throw elementUnavailable();
    }
    const after = await currentFrames();
    if (![main, frame].every(source => after.some(current =>
      current.frameId === source.frameId && current.documentId === source.documentId && current.url === source.url))) {
      throw elementUnavailable();
    }
    return { ...attachment, ...injection.result, tabId, tabUrl: url, windowId, frameId: frame.frameId,
      frameUrl: frame.frameId ? frame.url : undefined };
  } catch {
    throw elementUnavailable();
  }
}

async function withTaskPages<T>(
  task: Task,
  run: TaskRun,
  tabReferenceBudget: (request: string) => Promise<number>,
  consume: (text: string, attachments: Attachment[]) => Promise<T>,
) {
  const pages = new Map<string, Awaited<ReturnType<typeof resolvePage>>>();
  async function page(url: string, tabId?: number) {
    const key = identity(url);
    const cached = pages.get(key);
    if (cached) return cached;
    const resolved = await resolvePage(url, tabId);
    pages.set(key, resolved);
    return resolved;
  }
  try {
    let text = task.instruction;
    const triggerPage = run.pageUrl ? await page(run.pageUrl, run.tabId) : undefined;
    const resolveReference = async (url: string) => triggerPage && matchesTaskUrl(task.schedule, url)
      ? triggerPage : page(url);
    let referencedTarget = false;
    for (const { ref, from, to } of findTabReferences(text).reverse()) {
      // VFS 引用由快照层直读文件正文，无需绑定 / 导航网页标签；identity() 会剥掉 hash，
      // 若走普通网页绑定会把所有 VFS 路径折叠成同一个 vfs.html 页面。
      if (isVfsPageUrl(ref.url)) continue;
      const bound = await resolveReference(ref.url);
      if (bound === triggerPage) referencedTarget = true;
      text = text.slice(0, from) + tabReferenceToken({
        id: ref.id, tabId: bound.tabId, url: bound.url, title: bound.title,
      }) + text.slice(to);
    }
    if (triggerPage && !referencedTarget) {
      text += '\n' + tabReferenceToken({
        id: run.id, tabId: triggerPage.tabId, title: triggerPage.title, url: triggerPage.url,
      });
    }
    const attachments: Attachment[] = [];
    for (const attachment of task.attachments ?? []) {
      if (attachment.type !== 'element') {
        attachments.push(attachment);
        continue;
      }
      const url = attachment.tabUrl ?? run.pageUrl;
      if (!url) throw elementUnavailable();
      attachments.push(await bindElement(attachment, await page(url)));
    }
    if (findTabReferences(text).length) {
      const budget = await tabReferenceBudget(text).catch(() => 0);
      const { request, context } = await snapshotTabReferences(text, budget,
        new Set([...pages.values()].filter(page => page.owned).map(page => page.tabId)));
      if (findTabReferences(request).some(({ ref }) => ref.bodyUnavailable)) throw pageUnavailable();
      text = request + '\n<tab-reference-data>' + context + '</tab-reference-data>';
    }
    return await consume(text, attachments);
  } finally {
    await Promise.all([...pages.values()].map(page => page.owned?.release().catch(logReleaseError)));
  }
}

export { withTaskPages };
