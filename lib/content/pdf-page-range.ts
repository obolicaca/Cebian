// PDF 页码范围解析与语法校验（纯函数，无运行环境依赖）。
//
// 供 `entrypoints/offscreen/pdf.ts`、`lib/content/read-local-pdf.ts` 与虚拟 Shell
// `pdf2txt` 命令共用，作为 1-based 页码范围解析的单一事实源。

const PAGE_RANGE_PAIR_RE = /^(\d+)\s*-\s*(\d+)$/;
const PAGE_RANGE_SINGLE_RE = /^\d+$/;

/**
 * 校验显式传入的页码范围语法（如 `"1-3,7,10-12"` / `"5"`）。
 * 拒绝空白串、空分段（如 `","` / `"1,,2"`）或非法令牌，在真正加载 PDF 前快速失败。
 */
function validatePageRangeSpec(spec: string): void {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new Error('Page range cannot be empty.');
  }
  const rawParts = trimmed.split(',');
  for (const rawPart of rawParts) {
    const part = rawPart.trim();
    if (!part) {
      throw new Error(`Invalid page range: "${spec}"`);
    }
    if (!PAGE_RANGE_PAIR_RE.test(part) && !PAGE_RANGE_SINGLE_RE.test(part)) {
      throw new Error(`Invalid page range part: "${part}"`);
    }
  }
}

/**
 * 将 `pageRange` 字符串（如 `"1-3,7,10-12"` / `"5"` / `undefined`）解析为升序去重的
 * 1-based 页码数组，并钳制在 `[1, pageCount]` 范围内。
 *
 * - `undefined` 或全空白返回全部页 `[1..pageCount]`；
 * - 语法非法时抛出 Error；
 * - 语法合法但未命中任何页（例如页码超出总页数）时返回 `[]`。
 */
function parsePageRange(spec: string | undefined, pageCount: number): number[] {
  if (!spec || !spec.trim()) {
    return Array.from({ length: Math.max(0, pageCount) }, (_, i) => i + 1);
  }
  const out = new Set<number>();
  const parts = spec.split(',').map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    const m = PAGE_RANGE_PAIR_RE.exec(part);
    if (m) {
      let a = Number.parseInt(m[1], 10);
      let b = Number.parseInt(m[2], 10);
      if (a > b) [a, b] = [b, a];
      a = Math.max(1, a);
      b = Math.min(pageCount, b);
      for (let i = a; i <= b; i++) out.add(i);
      continue;
    }
    if (PAGE_RANGE_SINGLE_RE.test(part)) {
      const n = Number.parseInt(part, 10);
      if (n >= 1 && n <= pageCount) out.add(n);
      continue;
    }
    throw new Error(`Invalid page range part: "${part}"`);
  }
  return Array.from(out).sort((a, b) => a - b);
}

export { parsePageRange, validatePageRangeSpec };
