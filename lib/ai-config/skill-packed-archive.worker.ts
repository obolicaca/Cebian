import archiveWasmUrl from 'libarchive-wasm/dist/libarchive.wasm?url';
import type { PackedArchiveMessage } from './skill-packed-archive';

class UnsupportedArchive extends Error {}

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});

function crc32(bytes: Uint8Array): number {
  let result = 0xffffffff;
  for (const byte of bytes) result = (result >>> 8) ^ CRC32_TABLE[(result ^ byte) & 0xff];
  return (result ^ 0xffffffff) >>> 0;
}

/** A RAR reader can treat physical EOF as a normal end of the entry list.
 * Follow block lengths to confirm the end marker and collect file checksums. */
function rarChecksums(bytes: Uint8Array): (number | undefined)[] | undefined {
  if (bytes[0] !== 0x52) return;
  const view = new DataView(bytes.buffer);
  const checksums: (number | undefined)[] = [];
  if (bytes[6] === 0) {
    for (let offset = 7; offset + 7 <= bytes.length;) {
      const type = bytes[offset + 2];
      const flags = view.getUint16(offset + 3, true);
      const size = view.getUint16(offset + 5, true);
      const end = offset + size;
      if (size < 7 || end > bytes.length) break;
      if (type === 0x7b) return checksums;
      if (type === 0x74) {
        if (size < 32) break;
        checksums.push(view.getUint32(offset + 16, true));
      }
      let dataSize = 0;
      if (flags & 0x8000) {
        if (size < 11) break;
        dataSize = view.getUint32(offset + 7, true);
        if ((type === 0x74 || type === 0x7a) && (flags & 0x0100)) {
          if (size < 40 || view.getUint32(offset + 32, true) !== 0) break;
        }
      }
      offset = end + dataSize;
    }
  } else {
    let position = 8;
    function readVint(end: number): number {
      let value = 0;
      let factor = 1;
      while (position < end && factor <= Number.MAX_SAFE_INTEGER) {
        const byte = bytes[position++];
        value += (byte & 0x7f) * factor;
        if (byte < 0x80 && Number.isSafeInteger(value)) return value;
        factor *= 128;
      }
      throw new Error('Invalid RAR header');
    }
    while (position + 4 < bytes.length) {
      const headerCrc = view.getUint32(position, true);
      position += 4; // CRC32.
      const headerStart = position;
      const size = readVint(bytes.length);
      const end = position + size;
      if (end > bytes.length) break;
      if (crc32(bytes.subarray(headerStart, end)) !== headerCrc) throw new Error('Invalid RAR header checksum');
      const type = readVint(end);
      const flags = readVint(end);
      const extraSize = flags & 1 ? readVint(end) : 0;
      const dataSize = flags & 2 ? readVint(end) : 0;
      if (dataSize > bytes.length - end) break;
      if (type === 5) return checksums;
      if (type === 2) {
        const fileFlags = readVint(end);
        readVint(end); // Unpacked size.
        readVint(end); // Attributes.
        if (fileFlags & 2) position += 4; // Modification time.
        const extraStart = end - extraSize;
        if (position + (fileFlags & 4 ? 4 : 0) > extraStart) break;
        checksums.push(fileFlags & 4 ? view.getUint32(position, true) : undefined);
        position = extraStart;
        while (position < end) {
          const extraFieldSize = readVint(end);
          const extraEnd = position + extraFieldSize;
          if (extraEnd > end) throw new Error('Invalid RAR extra field');
          if (readVint(extraEnd) === 5) throw new Error('RAR link entries are unsupported');
          position = extraEnd;
        }
      }
      position = end + dataSize;
    }
  }
  throw new Error('Incomplete RAR archive');
}

function selectEntry(
  port: MessagePort,
  entry: Extract<PackedArchiveMessage, { type: 'entry' }>,
): Promise<string | null> {
  return new Promise((resolve) => {
    port.onmessage = ({ data }: MessageEvent<string | null>) => resolve(data);
    port.postMessage(entry);
  });
}

async function unpack(blob: Blob, port: MessagePort): Promise<void> {
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const checksums = rarChecksums(bytes);
    const { ArchiveReader, libarchiveWasm } = await import('libarchive-wasm');
    const archive = await libarchiveWasm({
      locateFile: () => new URL(archiveWasmUrl, self.location.href).href,
    });
    const reader = new ArchiveReader(archive, new Int8Array(bytes.buffer));
    const checkReaderError = () => {
      const error = archive.error_string(reader.archive);
      if (error) throw new Error(error);
    };
    try {
      const files: [string, Uint8Array][] = [];
      const buffers: ArrayBuffer[] = [];
      let entryCount = 0;
      for (const entry of reader.entries()) {
        checkReaderError();
        const type = entry.getFiletype();
        const directory = type === 'Directory';
        const name = entry.getPathname();
        const size = entry.getSize();
        if (entry.isEncrypted()) throw new UnsupportedArchive();
        if (!name || entry.getSymlinkTarget() || entry.getHardlinkTarget() || (!directory && type !== 'File')
          || !Number.isSafeInteger(size) || size < 0) {
          throw new Error('Invalid archive entry');
        }
        const index = entryCount++;
        const path = await selectEntry(port, { type: 'entry', index, path: name, size, directory });
        if (path === null) continue;

        const data = (size > 0 ? entry.readData() : undefined) ?? new Int8Array();
        checkReaderError();
        // Read through entry EOF so the decoder checks its checksum and
        // detect sizes truncated to 32 bits by the WASM wrapper.
        if (data.byteLength !== size || reader.readData(1).byteLength !== 0) {
          throw new Error('Invalid archive entry size');
        }
        checkReaderError();
        const checksum = checksums?.[index];
        if (checksum !== undefined && crc32(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)) !== checksum) {
          throw new Error('Invalid RAR entry checksum');
        }
        files.push([path, new Uint8Array(data.buffer, data.byteOffset, data.byteLength)]);
        buffers.push(data.buffer as ArrayBuffer);
      }
      checkReaderError();
      if (checksums && checksums.length !== entryCount) throw new Error('Incomplete RAR archive');
      port.postMessage({ type: 'done', files, entryCount } satisfies PackedArchiveMessage, buffers);
    } finally {
      reader.free();
    }
  } catch (error) {
    const unsupported = error instanceof UnsupportedArchive
      || (error instanceof Error && /encrypted|passphrase|solid/i.test(error.message));
    port.postMessage({ type: 'error', unsupported } satisfies PackedArchiveMessage);
  } finally {
    port.close();
  }
}

self.addEventListener('message', ({ data }: MessageEvent<{ blob: Blob; port: MessagePort }>) => {
  void unpack(data.blob, data.port);
}, { once: true });
