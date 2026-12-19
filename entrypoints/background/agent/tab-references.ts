import { compactTabText, findTabReferences, isReferenceableTab, tabLink, tabReferenceToken, type TabReference } from '@/lib/agent/tab-references';
import { vfs } from '@/lib/persistence/vfs';
import { isVfsPageUrl, vfsFileName, vfsPathFromUrl } from '@/lib/persistence/vfs-paths';
import { isBinaryContent } from '@/lib/tools/fs-helpers';
import { readPageTool } from '@/lib/tools/read-page';

type TabSnapshot = { title: string; url?: string } & (
  | { body: string; truncated: boolean; bodyUnavailable?: never }
  | { body?: never; truncated?: never; bodyUnavailable: true }
);

/** 截断语义与网页正文一致：超限时优先回退到 limit 内最后一个空行边界。 */
function clipBody(body: string, limit: number) {
  const truncated = body.length > limit;
  if (truncated) {
    const boundary = body.lastIndexOf('\n\n', limit);
    body = body.slice(0, boundary > limit / 2 ? boundary : limit);
  }
  return { body, truncated };
}

async function readTabBody(id: string, tabId: number, mode: 'markdown' | 'text', limit: number, timeout: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Page read timed out'));
      }, timeout);
    });
    const result = await Promise.race([
      readPageTool.execute(id, { tabId, mode, maxLength: limit }, controller.signal),
      deadline,
    ]);
    const body = result.content.find((part) => part.type === 'text')?.text ?? '';
    return body === '(page has no body element)' ? '' : body;
  } finally {
    clearTimeout(timer);
  }
}

// VFS 引用以固化路径为身份（同一标签页先后引用两个文件是两条来源）；网页按 url。
const sourceKey = (ref: TabReference) => `${ref.tabId}:${ref.vfsPath ?? ref.url}`;

/**
 * 本扩展 VFS 预览页的引用：正文直接读 VFS 文件，不走页面注入（扩展页无法 executeScript）。
 * 目录（stat 判定）、附件快照页、读取失败 / 文件不存在 / 空文件 / 二进制内容都回落仅引用，不抛错。
 */
async function readVfsSnapshot(ref: TabReference, limit: number): Promise<TabSnapshot> {
  const fallback = { title: ref.title, url: tabLink(ref.url), bodyUnavailable: true } as const;
  // 引用 token 固化了创建那一刻的文件路径（vfsPath）；页内 hash 路由不更新 tab.url，
  // 以 token 为准。老 token 无 vfsPath 时回落 url 解析。
  const path = ref.vfsPath ?? vfsPathFromUrl(ref.url);
  if (path === undefined) return fallback;
  const title = vfsFileName(path) || ref.title;
  try {
    // 标签页可能已整页导航到别处：不再是 VFS 页时不能拿原路径正文冒充。
    // 同一 VFS 文档内的 hash 切换不更新 tab.url，无法据此判断当前文件——
    // 引用语义本就是「引用创建时看到的那个文件」，按 token 固化路径读取。
    const tab = await chrome.tabs.get(ref.tabId).catch(() => undefined);
    if (!tab || !isVfsPageUrl(tab.url)) return fallback;
    if ((await vfs.stat(path)).isDirectory()) return { ...fallback, title };
    const bytes = await vfs.readFile(path) as unknown as Uint8Array;
    if (isBinaryContent(bytes)) return { ...fallback, title };
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!text.trim()) return { ...fallback, title };
    return { title, url: fallback.url, ...clipBody(text, limit) };
  } catch {
    return { ...fallback, title };
  }
}

async function readSnapshot(ref: TabReference, limit: number, deadline: number, waitForBody: boolean): Promise<TabSnapshot> {
  const fallback = { title: ref.title, url: tabLink(ref.url), bodyUnavailable: true } as const;
  if (!isReferenceableTab(ref.url) || limit < 100 || Date.now() >= deadline) return fallback;
  // VFS 页走文件读取分支，绝不尝试页面注入（快照页已被 isReferenceableTab 挡下，readVfsSnapshot 再兜底一层）。
  if (isVfsPageUrl(ref.url)) return readVfsSnapshot(ref, limit);
  const getMatchingTab = async () => {
    const tab = await chrome.tabs.get(ref.tabId).catch(() => undefined);
    return tab?.url === ref.url ? tab : undefined;
  };
  const tab = await getMatchingTab();
  if (!tab) return fallback;
  const tabDeadline = Math.min(deadline, Date.now() + 10_000);
  const remaining = tabDeadline - Date.now();
  if (remaining <= 0) return fallback;
  // Reserve part of the deadline for plain text if Markdown conversion hangs.
  let body = await readTabBody(ref.id, ref.tabId, 'markdown', limit + 1, Math.floor(remaining * 0.75)).catch(() => '');
  let retryDelay = 150;
  while (!body.trim()) {
    if (!await getMatchingTab()) return fallback;
    const textTime = tabDeadline - Date.now();
    if (textTime <= 0) return fallback;
    try {
      body = await readTabBody(ref.id, ref.tabId, 'text', limit + 1, textTime);
    } catch {
      return fallback;
    }
    if (!waitForBody || body.trim()) break;
    // A newly opened tab can finish navigating before the app renders its first text.
    await new Promise(resolve => setTimeout(resolve, Math.min(retryDelay, Math.max(0, tabDeadline - Date.now()))));
    retryDelay = Math.min(retryDelay * 2, 1000);
  }
  if (!body.trim() || !await getMatchingTab()) return fallback;
  return { title: tab.title ?? ref.title, url: fallback.url, ...clipBody(body, limit) };
}

export async function snapshotTabReferences(text: string, budget = 16000, newlyOpenedTabs?: ReadonlySet<number>) {
  const tokens = findTabReferences(text);
  const sources = new Map<string, { snapshot: TabSnapshot; index: number }>();
  const pageCount = new Set(tokens.filter(({ ref }) => isReferenceableTab(ref.url)).map(({ ref }) => sourceKey(ref))).size;
  const limit = Math.min(6000, Math.floor(budget / Math.max(1, pageCount)));
  const deadline = Date.now() + 25_000;
  let request = '';
  let cursor = 0;
  for (const { ref, from, to } of tokens) {
    const key = sourceKey(ref);
    let entry = sources.get(key);
    if (!entry) {
      entry = { snapshot: await readSnapshot(ref, limit, deadline, newlyOpenedTabs?.has(ref.tabId) === true), index: sources.size + 1 };
      sources.set(key, entry);
    }
    const { snapshot, index } = entry;
    const summary = snapshot.body && compactTabText(snapshot.body.replace(/^#{1,6}\s+.*$/gm, '').trim() || snapshot.body, 160);
    request += text.slice(cursor, from) + tabReferenceToken({
      id: ref.id, tabId: ref.tabId, title: snapshot.title, url: snapshot.url ?? '', source: index,
      truncated: snapshot.truncated, summary, bodyUnavailable: snapshot.bodyUnavailable,
      ...(ref.vfsPath !== undefined && { vfsPath: ref.vfsPath }),
    });
    cursor = to;
  }
  const context = sources.size
    ? JSON.stringify(Array.from(sources.values(), ({ snapshot }) => snapshot)).replaceAll('<', '\\u003c')
    : '';
  return { request: request + text.slice(cursor), context };
}
