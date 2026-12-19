import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findTabReferences, tabReferenceToken } from '@/lib/agent/tab-references';
import { vfs } from '@/lib/persistence/vfs';
import { readPageTool } from '@/lib/tools/read-page';
import { snapshotTabReferences } from './tab-references';

vi.mock('@/lib/tools/read-page', () => ({ readPageTool: { execute: vi.fn() } }));

const url = 'https://example.test/guide/windows';
const tab = { url, title: 'Windows guide' };
const reference = tabReferenceToken({ id: 'ref-1', tabId: 12, title: tab.title, url });
const extensionId = 'cebian-test-id';
const vfsPageUrl = `chrome-extension://${extensionId}/vfs.html`;
const vfsFileUrl = (path: string) => vfsPageUrl + '#' + encodeURIComponent(path);
const getTab = vi.fn();
const read = vi.mocked(readPageTool.execute);
const pageText = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });

beforeEach(() => {
  getTab.mockReset().mockResolvedValue(tab);
  read.mockReset();
  vi.stubGlobal('chrome', {
    tabs: { get: getTab },
    runtime: { id: extensionId, getURL: (path: string) => `chrome-extension://${extensionId}/${path.replace(/^\//u, '')}` },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('snapshotTabReferences', () => {
  it('uses Markdown when available', async () => {
    read.mockResolvedValueOnce(pageText('## Guide'));
    const { context } = await snapshotTabReferences(reference);
    expect(JSON.parse(context)).toMatchObject([{ body: '## Guide', url }]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each(['error', 'empty'] as const)('falls back to visible text when Markdown returns %s', async (failure) => {
    if (failure === 'error') read.mockRejectedValueOnce(new Error('Offscreen conversion unavailable'));
    else read.mockResolvedValueOnce(pageText('   '));
    read.mockResolvedValueOnce(pageText('Visible installation instructions'));
    const { request, context } = await snapshotTabReferences(reference + ' summarize');
    expect(request).toMatch(/page 1:.* summarize$/);
    expect(JSON.parse(context)).toMatchObject([{ body: 'Visible installation instructions', title: 'Windows guide', url }]);
    expect(read.mock.calls.map(([, params]) => params.mode)).toEqual(['markdown', 'text']);
  });

  it.each(['render', 'navigate', 'stay empty'] as const)('waits for a newly opened page to %s', async outcome => {
    vi.useFakeTimers();
    try {
      read.mockResolvedValue(pageText(''));
      const pending = snapshotTabReferences(reference, 16000, new Set([12]));
      await vi.advanceTimersByTimeAsync(100);
      expect(read).toHaveBeenCalledTimes(2);
      if (outcome === 'render') read.mockResolvedValue(pageText('Fresh verification code'));
      if (outcome === 'navigate') getTab.mockResolvedValue({ url: 'https://example.test/other' });
      await vi.advanceTimersByTimeAsync(10_000);
      const [snapshot] = JSON.parse((await pending).context);
      if (outcome === 'render') expect(snapshot.body).toBe('Fresh verification code');
      else expect(snapshot.bodyUnavailable).toBe(true);
      if (outcome === 'navigate') expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never falls back to the contents of a page that has navigated', async () => {
    read.mockRejectedValueOnce(new Error('Offscreen conversion unavailable'));
    getTab.mockResolvedValueOnce(tab).mockResolvedValueOnce({ url: 'https://example.test/different' });
    const { context } = await snapshotTabReferences(reference);
    expect(JSON.parse(context)).toEqual([{ title: tab.title, url, bodyUnavailable: true }]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reserves time for plain text if Markdown conversion hangs', async () => {
    vi.useFakeTimers();
    try {
      read.mockImplementationOnce(() => new Promise(() => {}));
      read.mockResolvedValueOnce(pageText('Visible instructions'));
      const snapshot = snapshotTabReferences(reference);
      await vi.advanceTimersByTimeAsync(7500);
      expect(JSON.parse((await snapshot).context)).toMatchObject([{ body: 'Visible instructions' }]);
      expect(read.mock.calls[0][2]?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves the question and a link when the browser denies both reads', async () => {
    read.mockRejectedValue(new Error('Cannot access contents of the page'));
    const { context, request } = await snapshotTabReferences(reference + ' my question');
    expect(JSON.parse(context)).toEqual([{ title: tab.title, url, bodyUnavailable: true }]);
    expect(findTabReferences(request)[0]?.ref).toMatchObject({ source: 1, bodyUnavailable: true });
    expect(request).toMatch(/ my question$/);
  });

  it('retains good sources next to restricted tabs and omits private URL schemes', async () => {
    const localUrl = 'file:///Users/test/private.txt';
    const localTab = tabReferenceToken({ id: 'local', tabId: 13, title: 'Local file', url: localUrl });
    read.mockResolvedValueOnce(pageText('Readable instructions'));
    const { context, request } = await snapshotTabReferences(localTab + ' ' + reference);
    expect(JSON.parse(context)).toMatchObject([
      { title: 'Local file', bodyUnavailable: true },
      { url, body: 'Readable instructions' },
    ]);
    expect(context).not.toContain(localUrl);
    expect(findTabReferences(request).map(({ ref }) => ref.url)).toEqual(['', url]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('sends title and URL when no body budget remains', async () => {
    const { context } = await snapshotTabReferences(reference, 0);
    expect(JSON.parse(context)).toMatchObject([{ url, bodyUnavailable: true }]);
    expect(read).not.toHaveBeenCalled();
  });

  it('sends the original reference when the tab has been closed', async () => {
    getTab.mockRejectedValue(new Error('Tab not found'));
    const { context } = await snapshotTabReferences(reference);
    expect(JSON.parse(context)).toMatchObject([{ title: tab.title, url, bodyUnavailable: true }]);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('snapshotTabReferences — VFS 标签页', () => {
  const vfsReference = (path: string, title = 'notes.md') =>
    tabReferenceToken({ id: 'vfs-ref', tabId: 21, title, url: vfsFileUrl(path), vfsPath: path });

  it('文件页正文直接来自 VFS，不经页面注入', async () => {
    const name = `notes-${crypto.randomUUID()}.md`;
    const path = `/workspaces/vfs-ref-test/${name}`;
    await vfs.writeFile(path, '# 标题\n\n第一段正文\n\n第二段正文');
    getTab.mockResolvedValue({ url: vfsFileUrl(path), title: 'VFS — Cebian' });
    const { context, request } = await snapshotTabReferences(vfsReference(path) + ' 总结');
    expect(JSON.parse(context)).toMatchObject([{ body: '# 标题\n\n第一段正文\n\n第二段正文', url: vfsFileUrl(path), truncated: false }]);
    expect(read).not.toHaveBeenCalled();
    expect(findTabReferences(request)[0].ref).toMatchObject({ source: 1, title: name, summary: '第一段正文 第二段正文' });
    expect(findTabReferences(request)[0].ref.bodyUnavailable).toBeUndefined();
    expect(request).toMatch(/ 总结$/u);
    await vfs.unlink(path);
  });

  it('超长正文沿用网页的 limit / truncated 语义', async () => {
    const path = `/workspaces/vfs-ref-test/long-${crypto.randomUUID()}.txt`;
    const body = 'x'.repeat(4000) + '\n\n' + 'y'.repeat(4000);
    await vfs.writeFile(path, body);
    getTab.mockResolvedValue({ url: vfsFileUrl(path), title: 'VFS — Cebian' });
    const { context } = await snapshotTabReferences(vfsReference(path));
    const [snapshot] = JSON.parse(context);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.body).toBe('x'.repeat(4000));
    await vfs.unlink(path);
  });

  it('空文件回落仅引用', async () => {
    const path = `/workspaces/vfs-ref-test/empty-${crypto.randomUUID()}.txt`;
    await vfs.writeFile(path, '   ');
    getTab.mockResolvedValue({ url: vfsFileUrl(path), title: 'VFS — Cebian' });
    const { context } = await snapshotTabReferences(vfsReference(path));
    expect(JSON.parse(context)).toMatchObject([{ bodyUnavailable: true }]);
    expect(read).not.toHaveBeenCalled();
    await vfs.unlink(path);
  });

  it('目录页回落仅引用', async () => {
    const path = '/workspaces/vfs-ref-test';
    await vfs.writeFile(path + '/probe.txt', 'x');
    await vfs.unlink(path + '/probe.txt');
    getTab.mockResolvedValue({ url: vfsFileUrl(path), title: 'VFS — Cebian' });
    const { context } = await snapshotTabReferences(vfsReference(path));
    expect(JSON.parse(context)).toMatchObject([{ bodyUnavailable: true, url: vfsFileUrl(path) }]);
    expect(read).not.toHaveBeenCalled();
  });

  it('不存在的文件回落仅引用，不抛错', async () => {
    const path = `/workspaces/vfs-ref-test/missing-${crypto.randomUUID()}.md`;
    getTab.mockResolvedValue({ url: vfsFileUrl(path), title: 'VFS — Cebian' });
    const { context } = await snapshotTabReferences(vfsReference(path));
    expect(JSON.parse(context)).toMatchObject([{ bodyUnavailable: true }]);
    expect(read).not.toHaveBeenCalled();
  });

  it('附件快照页保持仅引用', async () => {
    const snapshotUrl = vfsPageUrl + '#attachment=some-id';
    getTab.mockResolvedValue({ url: snapshotUrl, title: 'VFS — Cebian' });
    const token = tabReferenceToken({ id: 'snap', tabId: 21, title: '快照', url: snapshotUrl });
    const { context } = await snapshotTabReferences(token);
    expect(JSON.parse(context)).toMatchObject([{ bodyUnavailable: true, url: snapshotUrl }]);
    expect(read).not.toHaveBeenCalled();
  });

  it('标签页已导航到别处时不读取原路径正文', async () => {
    const path = `/workspaces/vfs-ref-test/nav-${crypto.randomUUID()}.md`;
    await vfs.writeFile(path, '不该被读到的正文');
    getTab.mockResolvedValue({ url: 'https://example.test/other', title: 'Other' });
    const { context } = await snapshotTabReferences(vfsReference(path));
    expect(JSON.parse(context)).toMatchObject([{ bodyUnavailable: true }]);
    expect(read).not.toHaveBeenCalled();
    await vfs.unlink(path);
  });

  it('页内 hash 切换文件后仍按引用固化的路径读正文（tab.url 停留在加载时地址）', async () => {
    const path = `/workspaces/vfs-ref-test/pinned-${crypto.randomUUID()}.md`;
    await vfs.writeFile(path, '引用创建时的正文');
    // 标签页在同一 VFS 文档内切到了别的文件：tab.url 不更新，仍是文档加载时的地址。
    getTab.mockResolvedValue({ url: vfsFileUrl('/workspaces/vfs-ref-test/other.md'), title: 'VFS — Cebian' });
    const { context } = await snapshotTabReferences(vfsReference(path));
    expect(JSON.parse(context)).toMatchObject([{ body: '引用创建时的正文', url: vfsFileUrl(path) }]);
    expect(read).not.toHaveBeenCalled();
    await vfs.unlink(path);
  });

  it('老 token（无 vfsPath）按 url 解析路径，行为不变', async () => {
    const path = `/workspaces/vfs-ref-test/legacy-${crypto.randomUUID()}.md`;
    await vfs.writeFile(path, '旧引用正文');
    getTab.mockResolvedValue({ url: vfsFileUrl(path), title: 'VFS — Cebian' });
    const legacy = tabReferenceToken({ id: 'legacy', tabId: 21, title: 'legacy.md', url: vfsFileUrl(path) });
    const { context } = await snapshotTabReferences(legacy);
    expect(JSON.parse(context)).toMatchObject([{ body: '旧引用正文' }]);
    await vfs.unlink(path);
  });

  it('其他扩展的 vfs 页保持仅引用', async () => {
    const foreignUrl = `chrome-extension://other-extension/vfs.html#${encodeURIComponent('/workspaces/s/a.md')}`;
    getTab.mockResolvedValue({ url: foreignUrl, title: 'Other VFS' });
    const token = tabReferenceToken({ id: 'foreign', tabId: 22, title: 'Other VFS', url: foreignUrl });
    const { context } = await snapshotTabReferences(token);
    expect(JSON.parse(context)).toMatchObject([{ bodyUnavailable: true }]);
    expect(read).not.toHaveBeenCalled();
  });

  it('没有正文预算时 VFS 引用同样仅引用', async () => {
    const path = `/workspaces/vfs-ref-test/budget-${crypto.randomUUID()}.md`;
    await vfs.writeFile(path, '正文');
    getTab.mockResolvedValue({ url: vfsFileUrl(path), title: 'VFS — Cebian' });
    const { context } = await snapshotTabReferences(vfsReference(path), 0);
    expect(JSON.parse(context)).toMatchObject([{ bodyUnavailable: true }]);
    expect(read).not.toHaveBeenCalled();
    await vfs.unlink(path);
  });
});
