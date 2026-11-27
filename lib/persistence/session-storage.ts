import { storage } from '#imports';

/**
 * 开着手机模拟的标签页 id。后台持有调试连接并负责写，侧边栏只读来点亮按钮。
 * WXT 定义存储项时会立即读取，storage.session 仅供后台和扩展页使用。
 */
export const mobileEmulatedTabs = storage.defineItem<number[]>(
  'session:mobileEmulatedTabs',
  { fallback: [] },
);
