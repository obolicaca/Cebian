import { loadPdfJs } from './pdf-loader';
import { parsePageRange, validatePageRangeSpec } from './pdf-page-range';

/** PDF.js 将本地字节的所有权转给自己的 Worker，避免再进入 AnyDoc 的 WASM 内存。 */
export async function readLocalPdf(file: Blob, signal: AbortSignal, pageRange?: string): Promise<string> {
  signal.throwIfAborted();
  const normalizedRange = pageRange?.trim();
  if (normalizedRange) {
    validatePageRangeSpec(normalizedRange);
  }
  const { getDocument } = await loadPdfJs();
  const data = new Uint8Array(await file.arrayBuffer());
  signal.throwIfAborted();
  const loading = getDocument({ data, useWasm: false });
  const stop = () => { void loading.destroy().catch(() => {}); };
  let rejectOnAbort: ((reason: unknown) => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => { rejectOnAbort = reject; });
  void cancelled.catch(() => {});
  const abort = () => {
    stop();
    rejectOnAbort?.(signal.reason);
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const pdf = await Promise.race([loading.promise, cancelled]);
    const pageNumbers = parsePageRange(normalizedRange, pdf.numPages);
    if (normalizedRange && pageNumbers.length === 0) {
      throw new Error(`Page range "${normalizedRange}" matched no pages (document has ${pdf.numPages} page(s)).`);
    }
    const pages: string[] = [];
    let scanned = 0;
    for (const number of pageNumbers) {
      signal.throwIfAborted();
      const page = await Promise.race([pdf.getPage(number), cancelled]);
      const content = await Promise.race([page.getTextContent(), cancelled]);
      const text = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim();
      page.cleanup();
      if (text) pages.push(`## Page ${number}\n\n${text}`);
      else scanned++;
    }
    if (!pages.length) throw new Error('needsOcr');
    if (scanned) pages.push(`[${scanned} page(s) had no extractable text and may need OCR.]`);
    return pages.join('\n\n');
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted();
    if (error instanceof Error && error.name === 'PasswordException') throw new Error('encrypted');
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    stop();
  }
}
