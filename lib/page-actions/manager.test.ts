import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { listLibraryFavorites, removeLibraryFavorite, subscribeLibraryFavorites } from '@/lib/library/favorites';
import { setupPageActions } from './manager';
import { PAGE_ACTION_KIND } from './types';

// setupPageActions 每上下文只注册一次：整份测试共享一次注册，用 sender 区分场景。
function installHandlers() {
  // fakeBrowser 未实现 onConnect / getContexts / sidePanel：本测试只走 runtime 消息分支，补空实现。
  fakeBrowser.runtime.onConnect.addListener = vi.fn();
  (chrome.runtime as unknown as { getContexts: () => Promise<unknown[]> }).getContexts = async () => [];
  (chrome as unknown as { sidePanel?: unknown }).sidePanel = undefined;
  setupPageActions({
    runStream: async () => ({}),
    isChatBusy: () => false,
    materializeHandoff: async () => { throw new Error('not used'); },
    onContentPresent: () => {},
  });
}

async function sendFavorite(msg: Record<string, unknown>, sender: Record<string, unknown>): Promise<unknown> {
  // 收藏分支走 sendResponse 异步回执：等收藏库的变更通知（写入完成）后再读回执。
  let settleSave = () => {};
  const saved = new Promise<void>(resolve => {
    settleSave = resolve;
  });
  const off = subscribeLibraryFavorites(() => settleSave());
  let response: unknown = false;
  try {
  const results = await (fakeBrowser.runtime.onMessage.trigger as (...args: unknown[]) => Promise<unknown[]>)(
    msg, sender, (value: unknown) => { response = value; },
  );
    if (results.includes(true)) {
    // 写入完成（变更通知）与异步回执先后不定：等回执真正到达，另给失败兜底期限。
    await new Promise<void>(resolve => {
      const timer = setInterval(() => {
        if (response !== false) { clearInterval(timer); resolve(); }
      }, 5);
      setTimeout(() => { clearInterval(timer); resolve(); }, 2000);
    });
    await Promise.race([saved, new Promise(resolve => setTimeout(resolve, 2000))]);
      return response;
    }
    return results.find(result => result !== undefined) ?? response;
  } finally {
    off();
  }
}

const VFS_URL = fakeBrowser.runtime.getURL('/vfs.html') + '#%2Fuploads%2Fnotes.md';
const vfsSender = { id: fakeBrowser.runtime.id, url: VFS_URL, tab: { id: 7, windowId: 1, url: VFS_URL, title: 'notes.md' } };

describe('favorite_selection — VFS 来源准入', () => {
  it('本扩展 VFS 页划词收藏存 vfs 来源（路径 + 标题），老网页收藏不受影响', async () => {
    installHandlers();
    const result = await sendFavorite(
      { kind: PAGE_ACTION_KIND, type: 'favorite_selection', text: 'selected passage', title: 'notes.md', vfsPath: '/uploads/notes.md' },
      vfsSender,
    );
    expect(result).toBe(true);
    const favorites = await listLibraryFavorites();
    const snippet = favorites.find(favorite => favorite.kind === 'snippet');
    expect(snippet?.kind === 'snippet' && snippet.source).toEqual({ kind: 'vfs', path: '/uploads/notes.md', title: 'notes.md' });
    if (snippet) await removeLibraryFavorite(snippet.id);
  });

  it('拒绝：外部扩展 sender / 非 vfs 页伪装 vfsPath / 路径与页面 hash 不一致', async () => {
    installHandlers();
    const message = { kind: PAGE_ACTION_KIND, type: 'favorite_selection', text: 'selected', title: 'notes.md', vfsPath: '/uploads/notes.md' };
    expect(await sendFavorite(message, { ...vfsSender, id: 'other-extension' })).toBe(false);
    expect(await sendFavorite(message, {
      id: fakeBrowser.runtime.id,
      url: 'https://example.org/page',
      tab: { id: 8, windowId: 1, url: 'https://example.org/page', title: 'Page' },
    })).toBe(false);
    expect(await sendFavorite({ ...message, vfsPath: '/uploads/other.md' }, vfsSender)).toBe(false);
  });

  it('页内 hash 路由后 sender.url 停留在旧地址：以消息携带的 pageUrl 为准', async () => {
    installHandlers();
    // Chrome 的 sender.url 只记文档加载地址：VFS 页从根目录 hash 导航到文件后仍是根。
    const staleSender = {
      id: fakeBrowser.runtime.id,
      url: fakeBrowser.runtime.getURL('/vfs.html'),
      tab: { id: 9, windowId: 1, url: VFS_URL, title: 'notes.md' },
    };
    const result = await sendFavorite(
      { kind: PAGE_ACTION_KIND, type: 'favorite_selection', text: 'routed passage', title: 'notes.md', vfsPath: '/uploads/notes.md', pageUrl: VFS_URL },
      staleSender,
    );
    expect(result).toBe(true);
    const favorites = await listLibraryFavorites();
    const snippet = favorites.find(favorite => favorite.kind === 'snippet' && favorite.text === 'routed passage');
    expect(snippet?.kind === 'snippet' && snippet.source).toEqual({ kind: 'vfs', path: '/uploads/notes.md', title: 'notes.md' });
    if (snippet) await removeLibraryFavorite(snippet.id);
  });

  it('拒绝：pageUrl 与 vfsPath 不一致 / pageUrl 非本扩展 VFS 页', async () => {
    installHandlers();
    const base = { kind: PAGE_ACTION_KIND, type: 'favorite_selection', text: 'selected', title: 'notes.md', vfsPath: '/uploads/notes.md' };
    expect(await sendFavorite({ ...base, pageUrl: fakeBrowser.runtime.getURL('/vfs.html') + '#%2Fuploads%2Fother.md' }, vfsSender)).toBe(false);
    expect(await sendFavorite({ ...base, pageUrl: 'https://example.org/vfs.html#%2Fuploads%2Fnotes.md' }, vfsSender)).toBe(false);
    expect(await sendFavorite({ ...base, pageUrl: VFS_URL }, { ...vfsSender, id: 'other-extension' })).toBe(false);
  });
});
