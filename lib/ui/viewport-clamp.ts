/** 视口夹取：浮层尺寸大于视口时收敛到 gap，避免 Math.min 上界为负把浮层推出屏幕。 */
export function clampToViewport(value: number, size: number, viewport: number, gap: number): number {
  return Math.max(gap, Math.min(value, Math.max(gap, viewport - size - gap)));
}
