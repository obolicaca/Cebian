import { describe, expect, it, vi } from 'vitest';
import { isVfsPageUrl, screenshotModeUnavailable } from './capture-target';

describe('VFS 截图目标判定与模式可用性', () => {
  it('只认本扩展 vfs.html 页面，query / hash 变体都放行', () => {
    vi.stubGlobal('chrome', { runtime: { id: 'test', getURL: (path: string) => 'chrome-extension://test' + path } });
    try {
      expect(isVfsPageUrl('chrome-extension://test/vfs.html')).toBe(true);
      expect(isVfsPageUrl('chrome-extension://test/vfs.html#/uploads/a.md')).toBe(true);
      expect(isVfsPageUrl('chrome-extension://test/vfs.html?terminal=1&cmd=ls#/logs')).toBe(true);
      expect(isVfsPageUrl('chrome-extension://other/vfs.html')).toBe(false);
      expect(isVfsPageUrl('chrome-extension://test/vfs.html.extra')).toBe(false);
      expect(isVfsPageUrl('chrome-extension://test/vfs.htmlx#/a')).toBe(false);
      expect(isVfsPageUrl('chrome-extension://test/sidepanel.html')).toBe(false);
      expect(isVfsPageUrl('https://example.org/vfs.html')).toBe(false);
      expect(isVfsPageUrl(undefined)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('整页长截图仅对 VFS 目标禁用，网页三种模式全部可用', () => {
    expect(screenshotModeUnavailable('fullPage', true)).toBe('chat.composer.screenshotFullPageVfsUnavailable');
    expect(screenshotModeUnavailable('viewport', true)).toBeUndefined();
    expect(screenshotModeUnavailable('region', true)).toBeUndefined();
    expect(screenshotModeUnavailable('fullPage', false)).toBeUndefined();
    expect(screenshotModeUnavailable('viewport', false)).toBeUndefined();
    expect(screenshotModeUnavailable('region', false)).toBeUndefined();
  });
});
