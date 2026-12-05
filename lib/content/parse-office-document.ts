import { isOfficeDocument, MAX_OFFICE_BYTES, officeExtension } from './office-formats';

type Response = { text: string } | { error: string };

// 每次只将一个办公文件载入解析器，避免批量上传时同时复制多个大型文件。
let parseQueue = Promise.resolve();

export function parseOfficeDocument(name: string, source: Blob | (() => Promise<Blob>), signal?: AbortSignal): Promise<string> {
  const task = parseQueue.then(async () => {
    signal?.throwIfAborted();
    const file = typeof source === 'function' ? await source() : source;
    signal?.throwIfAborted();
    if (!isOfficeDocument(name) || file.size > MAX_OFFICE_BYTES) throw new Error('invalidOfficeFile');
    if (officeExtension(name) === '.pdf' && file.size >= 32 * 1024 * 1024) {
      const { readLocalPdf } = await import('./read-local-pdf');
      const timeout = AbortSignal.timeout(90_000);
      return readLocalPdf(file, signal ? AbortSignal.any([signal, timeout]) : timeout);
    }
    const worker = new Worker(new URL('./parse-office-document.worker.ts', import.meta.url), { type: 'module' });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    try {
      return await new Promise<string>((resolve, reject) => {
        abort = () => reject(signal?.reason);
        signal?.addEventListener('abort', abort, { once: true });
        timeout = setTimeout(() => reject(new Error('officeTimeout')), 90_000);
        worker.onmessage = ({ data }: MessageEvent<Response>) => {
          if ('error' in data) reject(new Error(data.error));
          else resolve(data.text);
        };
        worker.onerror = worker.onmessageerror = () => reject(new Error('officeParse'));
        worker.postMessage({ name, file });
      });
    } finally {
      if (abort) signal?.removeEventListener('abort', abort);
      clearTimeout(timeout);
      worker.terminate();
    }
  });
  parseQueue = task.then(() => {}, () => {});
  if (!signal) return task;
  let abort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  return Promise.race([task, cancelled]).finally(() => {
    if (abort) signal.removeEventListener('abort', abort);
  });
}
