import { proxy, wrap } from 'comlink';

export interface PackedEntry {
  type: string;
  path: string;
  size: number;
}

export type PackedArchiveMessage =
  | { type: 'entry'; index: number; path: string; size: number; directory: boolean }
  | { type: 'done'; files: [string, Uint8Array][]; entryCount: number }
  | { type: 'error'; unsupported: boolean };

// The pinned libarchive.js worker exposes raw paths through Comlink.
// Its higher-level Archive API first converts those paths to object keys.
declare class ArchiveWorker {
  constructor(ready: () => void);
  open(blob: Blob, ready: () => void): void;
  hasEncryptedData(): boolean | null;
  listFiles(): PackedEntry[];
}

function hasUnsupportedRarOptions(bytes: Uint8Array): boolean {
  if (bytes[0] !== 0x52) return false; // 7z has no RAR header.
  if (bytes[6] === 0) {
    if (bytes[9] !== 0x73 || bytes.length < 14) throw new Error('Invalid RAR header');
    return (bytes[10] & 0x89) !== 0; // Volume, solid RAR4, or encrypted headers.
  }

  let position = 12; // RAR5 signature and header CRC32.
  function readVint(): number {
    let value = 0;
    let factor = 1;
    while (position < bytes.length && factor <= Number.MAX_SAFE_INTEGER) {
      const byte = bytes[position++];
      value += (byte & 0x7f) * factor;
      if (byte < 0x80 && Number.isSafeInteger(value)) return value;
      factor *= 128;
    }
    throw new Error('Invalid RAR header');
  }
  readVint(); // Header size.
  const type = readVint();
  if (type === 4) return true; // Header encryption.
  if (type !== 1) throw new Error('Invalid RAR header');
  const flags = readVint();
  if (flags & 1) readVint(); // Extra area size.
  if (flags & 2) readVint(); // Data area size.
  return (readVint() & 1) !== 0; // Volume.
}

type SelectEntry = (path: string, size: number, directory: boolean) => string | undefined;

/** libarchive.js initializes a UTF-8 locale when reading archive names. */
async function listPackedEntries(
  blob: Blob,
  unavailable: (unsupported: boolean) => Error,
): Promise<PackedEntry[]> {
  const worker = new Worker(chrome.runtime.getURL('libarchive/worker-bundle.js'), { type: 'module' });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const failure = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(unavailable(false)), 120_000);
      worker.onerror = () => reject(unavailable(false));
      worker.onmessageerror = () => reject(unavailable(false));
    });
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    const Bridge = wrap<typeof ArchiveWorker>(worker);
    const client = await Promise.race([new Bridge(proxy(markReady)), failure]);
    await Promise.race([ready, failure]);
    const opened = new Promise<void>((resolve, reject) => {
      void client.open(blob, proxy(resolve)).catch(reject);
    });
    await Promise.race([opened, failure]);

    try {
      if (await Promise.race([client.hasEncryptedData(), failure])) throw unavailable(true);
      return await Promise.race([client.listFiles(), failure]);
    } catch (error) {
      if (error instanceof Error && /encrypted|passphrase|solid/i.test(error.message)) throw unavailable(true);
      throw error;
    }

  } finally {
    clearTimeout(timeout);
    worker.terminate();
  }
}

/** The size and path of each entry are approved before its bytes are read. */
export async function readPackedSkillEntries(
  blob: Blob,
  select: SelectEntry,
  unavailable: (unsupported: boolean) => Error,
): Promise<[string, Uint8Array][]> {
  const header = new Uint8Array(await blob.slice(0, 128).arrayBuffer());
  if (hasUnsupportedRarOptions(header)) throw unavailable(true);
  const listing = await listPackedEntries(blob, unavailable);
  const worker = new Worker(new URL('./skill-packed-archive.worker.ts', import.meta.url), { type: 'module' });
  const { port1, port2 } = new MessageChannel();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise((resolve, reject) => {
      const fail = () => reject(unavailable(false));
      timeout = setTimeout(fail, 120_000);
      worker.onerror = fail;
      worker.onmessageerror = fail;
      port1.onmessageerror = fail;
      port1.onmessage = ({ data }: MessageEvent<PackedArchiveMessage>) => {
        try {
          if (data.type === 'entry') {
            const expected = listing[data.index];
            if (!expected || expected.size !== data.size
              || expected.type !== (data.directory ? 'DIR' : 'FILE') || typeof expected.path !== 'string') {
              throw unavailable(false);
            }
            // Verify ordinary names directly. Libarchive's C locale can
            // substitute asterisks when converting some Unicode names.
            if (!data.path.includes('*') && expected.path !== data.path) {
              throw unavailable(false);
            }
            const path = select(expected.path, data.size, data.directory);
            port1.postMessage(path ?? null);
          } else if (data.type === 'done') {
            if (data.entryCount !== listing.length) throw unavailable(false);
            resolve(data.files);
          } else {
            reject(unavailable(data.unsupported));
          }
        } catch (error) {
          reject(error);
        }
      };
      worker.postMessage({ blob, port: port2 }, [port2]);
    });
  } finally {
    clearTimeout(timeout);
    port1.close();
    worker.terminate();
  }
}
