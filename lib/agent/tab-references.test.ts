import { afterEach, describe, expect, it, vi } from 'vitest';
import { findTabReferences, isReferenceableTab, tabLink, tabReferenceToken } from './tab-references';

const extensionId = 'cebian-test-id';
const pageUrl = `chrome-extension://${extensionId}/vfs.html`;
const fileUrl = pageUrl + '#' + encodeURIComponent('/workspaces/s/notes.md');

afterEach(() => vi.unstubAllGlobals());

function stubRuntime(id: string | undefined) {
  vi.stubGlobal('chrome', { runtime: { id, getURL: (path: string) => `chrome-extension://${id}/${path.replace(/^\//u, '')}` } });
}

describe('isReferenceableTab', () => {
  it('本扩展 vfs 文件 / 目录页可引用，快照页保持仅引用', () => {
    stubRuntime(extensionId);
    expect(isReferenceableTab(fileUrl)).toBe(true);
    expect(isReferenceableTab(pageUrl)).toBe(true);
    expect(isReferenceableTab(pageUrl + '#attachment=some-id')).toBe(false);
  });

  it('其他扩展页、网页 PDF 与不可注入协议仍不可引用', () => {
    stubRuntime(extensionId);
    expect(isReferenceableTab(`chrome-extension://other-extension/vfs.html#${encodeURIComponent('/a.md')}`)).toBe(false);
    expect(isReferenceableTab(`chrome-extension://${extensionId}/settings.html`)).toBe(false);
    expect(isReferenceableTab('https://example.test/report.pdf')).toBe(false);
    expect(isReferenceableTab('file:///Users/test/private.txt')).toBe(false);
    expect(isReferenceableTab(undefined)).toBe(false);
  });

  it('网页判定保持不变', () => {
    stubRuntime(extensionId);
    expect(isReferenceableTab('https://example.test/guide')).toBe(true);
    expect(isReferenceableTab('http://example.test/guide')).toBe(true);
  });
});

describe('tabLink', () => {
  it('http(s) 与本扩展 vfs 页可跳转，其余协议拒绝', () => {
    stubRuntime(extensionId);
    expect(tabLink('https://example.test/guide')).toBe('https://example.test/guide');
    expect(tabLink(fileUrl)).toBe(fileUrl);
    expect(tabLink(pageUrl + '#attachment=some-id')).toBe(pageUrl + '#attachment=some-id');
    expect(tabLink(`chrome-extension://other-extension/vfs.html#${encodeURIComponent('/a.md')}`)).toBeUndefined();
    expect(tabLink(`chrome-extension://${extensionId}/settings.html`)).toBeUndefined();
    expect(tabLink('javascript:alert(1)')).toBeUndefined();
    expect(tabLink('file:///Users/test/private.txt')).toBeUndefined();
  });
});

describe('引用 token 协议', () => {
  it('VFS 引用固化文件路径（vfsPath 可选字段），老 token（无可选字段）解析不变', () => {
    stubRuntime(extensionId);
    const reference = { id: 'ref-1', tabId: 12, title: 'notes.md', url: fileUrl, vfsPath: '/workspaces/s/notes.md' };
    const parsed = findTabReferences(tabReferenceToken(reference));
    expect(parsed).toHaveLength(1);
    expect(parsed[0].ref).toEqual(reference);
    const legacy = `⟦cebian-tab:${encodeURIComponent(JSON.stringify({ id: 'old', tabId: 3, title: 'Docs', url: 'https://example.test/' }))}⟧`;
    expect(findTabReferences(legacy)[0].ref).toEqual({ id: 'old', tabId: 3, title: 'Docs', url: 'https://example.test/' });
  });
});
