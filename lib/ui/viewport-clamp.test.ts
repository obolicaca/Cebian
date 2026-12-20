import { describe, expect, it } from 'vitest';
import { clampToViewport } from './viewport-clamp';

describe('clampToViewport', () => {
  it('居中值在空间足够时原样保留', () => {
    expect(clampToViewport(300, 100, 1000, 8)).toBe(300);
  });

  it('靠右溢出时夹到右边界', () => {
    expect(clampToViewport(900, 100, 1000, 8)).toBe(892);
  });

  it('靠左越界时夹到 gap', () => {
    expect(clampToViewport(-50, 100, 1000, 8)).toBe(8);
  });

  it('浮层比视口宽时收敛到 gap 而不是负值', () => {
    expect(clampToViewport(300, 600, 570, 8)).toBe(8);
    expect(clampToViewport(-20, 600, 570, 8)).toBe(8);
  });
});
