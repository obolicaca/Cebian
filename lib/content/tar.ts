import {
  ZStream, Z_BUF_ERROR, Z_NO_FLUSH, Z_OK, Z_STREAM_END,
  zlibInflate, zlibInflateEnd, zlibInflateInit2, zlibInflateReset,
} from 'pako';

const BLOCK_BYTES = 512;
const GZIP_OUTPUT_BYTES = 64 * 1024;
const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const TAR_OVERHEAD_BYTES = 8 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function invalidTar(): never {
  throw new Error('Invalid TAR archive');
}

function text(bytes: Uint8Array): string {
  const nul = bytes.indexOf(0);
  return decoder.decode(nul < 0 ? bytes : bytes.subarray(0, nul));
}

function octal(bytes: Uint8Array): number {
  const field = text(bytes).trim();
  if (!/^[0-7]+$/.test(field)) invalidTar();
  return Number.parseInt(field, 8);
}

export function isTarHeader(header: Uint8Array): boolean {
  if (header.byteLength !== BLOCK_BYTES) return false;
  try {
    const checksum = octal(header.subarray(148, 156));
    const actual = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    return checksum === actual;
  } catch {
    return false;
  }
}

function headerSize(bytes: Uint8Array): number {
  if (bytes[0] < 128) return octal(bytes);
  // GNU tar also encodes large sizes as positive base-256 numbers.
  if (bytes[0] !== 128) invalidTar();
  const size = bytes.subarray(1).reduce((value, byte) => value * 256 + byte, 0);
  if (!Number.isSafeInteger(size)) invalidTar();
  return size;
}

function headerPath(header: Uint8Array): string {
  const name = text(header.subarray(0, 100));
  const posix = text(header.subarray(257, 263)) === 'ustar';
  const prefix = posix ? text(header.subarray(345, 500)) : '';
  return prefix ? `${prefix}/${name}` : name;
}

function readPax(bytes: Uint8Array, fields: Map<string, string>): void {
  for (let offset = 0; offset < bytes.byteLength;) {
    const space = bytes.indexOf(32, offset);
    if (space <= offset) invalidTar();
    const length = decoder.decode(bytes.subarray(offset, space));
    const end = offset + Number(length);
    if (!/^[1-9][0-9]*$/.test(length) || end <= space + 2 || end > bytes.byteLength || bytes[end - 1] !== 10) {
      invalidTar();
    }
    const record = bytes.subarray(space + 1, end - 1);
    const equals = record.indexOf(61);
    if (equals <= 0) invalidTar();
    const key = decoder.decode(record.subarray(0, equals));
    if (key === 'SCHILY.realsize') invalidTar();
    if (key === 'path' || key === 'size' || key.startsWith('GNU.sparse.')) {
      fields.set(key, decoder.decode(record.subarray(equals + 1)));
    }
    offset = end;
  }
}

async function* readBlob(blob: Blob): AsyncGenerator<Uint8Array> {
  const reader = blob.stream().getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Inflate one GZIP member at a time. Each trailer is checked by zlib. */
async function* readGzip(blob: Blob): AsyncGenerator<Uint8Array> {
  const stream = new ZStream();
  const gzipWindowBits = 15 + 16;
  if (zlibInflateInit2(stream, gzipWindowBits) !== Z_OK) invalidTar();
  let completeMember = false;
  let padding = false;
  try {
    for await (const input of readBlob(blob)) {
      stream.input = input;
      stream.next_in = 0;
      stream.avail_in = input.byteLength;
      while (stream.avail_in > 0) {
        if (padding || (completeMember && input[stream.next_in] === 0)) {
          if (input.subarray(stream.next_in).some((byte) => byte !== 0)) invalidTar();
          padding = true;
          break;
        }
        if (completeMember && zlibInflateReset(stream) !== Z_OK) invalidTar();
        completeMember = false;
        for (;;) {
          stream.output = new Uint8Array(GZIP_OUTPUT_BYTES);
          stream.next_out = 0;
          stream.avail_out = stream.output.byteLength;
          const status = zlibInflate(stream, Z_NO_FLUSH);
          if (status !== Z_OK && status !== Z_STREAM_END && status !== Z_BUF_ERROR) invalidTar();
          if (stream.next_out) yield stream.output.subarray(0, stream.next_out);
          if (status === Z_STREAM_END) {
            completeMember = true;
            break;
          }
          if (status === Z_BUF_ERROR && stream.avail_in > 0) invalidTar();
          if (status === Z_BUF_ERROR || (stream.avail_in === 0 && stream.avail_out > 0)) break;
        }
      }
    }
    if (!completeMember) invalidTar();
  } finally {
    zlibInflateEnd(stream);
  }
}

class TarBlocks {
  private chunk: Uint8Array = new Uint8Array();
  private offset = 0;
  private total = 0;

  constructor(
    private readonly chunks: AsyncGenerator<Uint8Array>,
    private readonly maxBytes: number,
    private readonly tooLarge: () => never,
  ) {}

  private async next(): Promise<boolean> {
    while (this.offset === this.chunk.byteLength) {
      const { value, done } = await this.chunks.next();
      if (done) return false;
      this.total += value.byteLength;
      if (this.total > this.maxBytes) this.tooLarge();
      this.chunk = value;
      this.offset = 0;
    }
    return true;
  }

  async take(size: number, output?: Uint8Array): Promise<void> {
    for (let consumed = 0; consumed < size;) {
      if (!await this.next()) invalidTar();
      const count = Math.min(size - consumed, this.chunk.byteLength - this.offset);
      output?.set(this.chunk.subarray(this.offset, this.offset + count), consumed);
      this.offset += count;
      consumed += count;
    }
  }

  async finish(): Promise<void> {
    // Drain the stream to check the gzip trailer and allow zero-filled TAR padding.
    while (await this.next()) {
      if (this.chunk.subarray(this.offset).some((byte) => byte !== 0)) invalidTar();
      this.offset = this.chunk.byteLength;
    }
  }
}

interface TarOptions {
  gzip: boolean;
  maxBytes: number;
  tooLarge: () => never;
  include: (path: string, size: number, directory: boolean, prefix: Uint8Array) => string | undefined;
}

function decimal(value: string): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) invalidTar();
  return number;
}

/** GNU PAX sparse 1.0 stores a block-aligned map before the file's data. */
async function readSparseData(
  blocks: TarBlocks,
  storedSize: number,
  size: number,
  keep: boolean,
): Promise<Uint8Array | undefined> {
  const mapBlock = new Uint8Array(BLOCK_BYTES);
  let index = BLOCK_BYTES;
  let mapBytes = 0;
  async function readNumber(): Promise<number> {
    let number = 0;
    let digits = 0;
    for (;;) {
      if (index === BLOCK_BYTES) {
        mapBytes += BLOCK_BYTES;
        if (mapBytes > Math.min(storedSize, MAX_METADATA_BYTES)) invalidTar();
        await blocks.take(BLOCK_BYTES, mapBlock);
        index = 0;
      }
      const byte = mapBlock[index++];
      if (byte === 10 && digits > 0) return number;
      if (byte < 48 || byte > 57 || ++digits > 16) invalidTar();
      number = number * 10 + byte - 48;
      if (!Number.isSafeInteger(number)) invalidTar();
    }
  }

  const count = await readNumber();
  if (count > MAX_METADATA_BYTES / 4) invalidTar();
  const ranges: [offset: number, length: number][] = [];
  let dataBytes = 0;
  let previousEnd = 0;
  for (let range = 0; range < count; range++) {
    const offset = await readNumber();
    const length = await readNumber();
    if (offset < previousEnd || offset > size || length > size - offset) invalidTar();
    ranges.push([offset, length]);
    dataBytes += length;
    previousEnd = offset + length;
  }
  if (mapBlock.subarray(index).some((byte) => byte !== 0) || mapBytes + dataBytes !== storedSize) invalidTar();

  const data = keep ? new Uint8Array(size) : undefined;
  for (const [offset, length] of ranges) {
    await blocks.take(length, data?.subarray(offset, offset + length));
  }
  return data;
}

function tarEntryPath(name: string, directory: boolean): string | undefined {
  if (directory && (name === '.' || name === './')) return;
  const path = name.replace(/^(?:\.\/)+/, '');
  return directory ? path.replace(/\/$/, '') : path;
}

function isAppleDouble(path: string, prefix: Uint8Array): boolean {
  return path.slice(path.lastIndexOf('/') + 1).startsWith('._') &&
    prefix[0] === 0 && prefix[1] === 5 && prefix[2] === 22 && prefix[3] === 7;
}

export async function readTarEntries(blob: Blob, options: TarOptions): Promise<[string, Uint8Array][]> {
  const chunks = options.gzip ? readGzip(blob) : readBlob(blob);
  // Bound decompression even when archive metadata or ignored files are skipped.
  const blocks = new TarBlocks(chunks, 2 * options.maxBytes + TAR_OVERHEAD_BYTES, options.tooLarge);
  const entries: [string, Uint8Array][] = [];
  const header = new Uint8Array(BLOCK_BYTES);
  const globalFields = new Map<string, string>();
  const localFields = new Map<string, string>();
  let longName: string | undefined;
  try {
    for (;;) {
      await blocks.take(BLOCK_BYTES, header);
      if (header.every((byte) => byte === 0)) {
        await blocks.take(BLOCK_BYTES, header);
        if (header.some((byte) => byte !== 0) || localFields.size || longName !== undefined) invalidTar();
        await blocks.finish();
        return entries;
      }
      if (!isTarHeader(header)) invalidTar();

      const type = header[156];
      let size = headerSize(header.subarray(124, 136));
      if (type === 120 || type === 103 || type === 76) { // PAX local/global or GNU long name.
        if (size > MAX_METADATA_BYTES) invalidTar();
        const metadata = new Uint8Array(size);
        await blocks.take(size, metadata);
        if (type === 76) longName = text(metadata);
        else readPax(metadata, type === 120 ? localFields : globalFields);
      } else {
        const sparse = [...localFields.keys(), ...globalFields.keys()].some((key) => key.startsWith('GNU.sparse.'));
        const field = (key: string) => localFields.get(key) ?? globalFields.get(key);
        const path = (sparse && field('GNU.sparse.name')) || field('path') || longName || headerPath(header);
        const paxSize = localFields.get('size') ?? globalFields.get('size');
        if (paxSize) size = decimal(paxSize);
        const directory = type === 53 || (type === 0 && path.endsWith('/'));
        if (!directory && type !== 0 && type !== 48) invalidTar();
        if (size > options.maxBytes) options.tooLarge();
        if (sparse) {
          if (directory || field('GNU.sparse.major') !== '1' || field('GNU.sparse.minor') !== '0') invalidTar();
          const logicalSize = decimal(field('GNU.sparse.realsize') ?? '');
          if (logicalSize > options.maxBytes) options.tooLarge();
          const importPath = options.include(path, logicalSize, false, new Uint8Array());
          const data = await readSparseData(blocks, size, logicalSize, importPath !== undefined);
          if (importPath !== undefined && data) entries.push([importPath, data]);
        } else {
          const prefix = new Uint8Array(Math.min(size, 4));
          await blocks.take(prefix.byteLength, prefix);
          const importPath = options.include(path, size, directory, prefix);
          const data = importPath !== undefined ? new Uint8Array(size) : undefined;
          data?.set(prefix);
          await blocks.take(size - prefix.byteLength, data?.subarray(prefix.byteLength));
          if (importPath !== undefined && data) entries.push([importPath, data]);
        }
        localFields.clear();
        longName = undefined;
      }

      await blocks.take((BLOCK_BYTES - size % BLOCK_BYTES) % BLOCK_BYTES);
    }
  } finally {
    await chunks.return(undefined);
  }
}

export { isAppleDouble, tarEntryPath };
