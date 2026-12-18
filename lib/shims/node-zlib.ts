// 浏览器端 `node:zlib` 轻量 shim，基于仓库既有的 `pako` 实现。
//
// `just-bash/browser` 的 `gzip`/`gunzip`/`zcat` 与 `rg -z` 静态导入 `node:zlib`；
// 通过 `wxt.config.ts` 的 `resolve.alias` 映射到此模块，既避免未处理 `node:*` 残余，
// 又在流式 `onData` 阶段强制校验 `maxOutputLength`，防止恶意压缩炸弹耗尽内存。

import { Buffer } from 'buffer';
import { Deflate, Inflate } from 'pako';

type ZlibInput = string | ArrayBufferView | ArrayBuffer;

interface ZlibOptions {
  level?: number;
  maxOutputLength?: number;
}

interface CodedError extends Error {
  code: string;
}

interface ZlibError extends CodedError {
  errno: number;
}

interface CodedRangeError extends RangeError {
  code: string;
}

// 15 (最大窗口) + 16 (仅接受 RFC 1952 gzip 封装，拒绝纯 deflate / zlib 流)，与 Node `gunzipSync` 对齐。
const GZIP_WINDOW_BITS = 15 + 16;
const MIN_CHUNK_SIZE = 1024;
const DEFAULT_CHUNK_SIZE = 64 * 1024;

const textEncoder = new TextEncoder();

const constants = {
  Z_NO_FLUSH: 0,
  Z_PARTIAL_FLUSH: 1,
  Z_SYNC_FLUSH: 2,
  Z_FULL_FLUSH: 3,
  Z_FINISH: 4,
  Z_BLOCK: 5,
  Z_TREES: 6,
  Z_NO_COMPRESSION: 0,
  Z_BEST_SPEED: 1,
  Z_BEST_COMPRESSION: 9,
  Z_DEFAULT_COMPRESSION: -1,
  Z_FILTERED: 1,
  Z_HUFFMAN_ONLY: 2,
  Z_RLE: 3,
  Z_FIXED: 4,
  Z_DEFAULT_STRATEGY: 0,
} as const;

const ZLIB_ERROR_CODES: Readonly<Record<number, string>> = {
  [-2]: 'Z_STREAM_ERROR',
  [-3]: 'Z_DATA_ERROR',
  [-4]: 'Z_MEM_ERROR',
  [-5]: 'Z_BUF_ERROR',
};

function ensureGlobalBuffer(): void {
  // just-bash/browser 的 gzip/gunzip/zcat 内部直接调用全局 Buffer.from(...).toString('latin1')；
  // 浏览器页面与 MV3 Service Worker 默认没有全局 Buffer，按需补齐以免运行时 ReferenceError。
  globalThis.Buffer ??= Buffer;
}

function toBytes(input: ZlibInput): Uint8Array {
  if (typeof input === 'string') return textEncoder.encode(input);
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  const err = new TypeError(
    'The "buffer" argument must be a string, ArrayBuffer, or ArrayBufferView.',
  ) as TypeError & CodedError;
  err.code = 'ERR_INVALID_ARG_TYPE';
  throw err;
}

function createZlibError(errno: number, message?: string): ZlibError {
  const err = new Error(message || `zlib error (${errno})`) as ZlibError;
  err.errno = errno;
  err.code = ZLIB_ERROR_CODES[errno] ?? 'Z_ERRNO';
  return err;
}

function createRangeError(code: string, message: string): CodedRangeError {
  const err = new RangeError(message) as CodedRangeError;
  err.code = code;
  return err;
}

function validateMaxOutputLength(maxOutputLength: number | undefined): number | undefined {
  if (maxOutputLength === undefined) return undefined;
  if (!Number.isFinite(maxOutputLength) || maxOutputLength < 0) {
    throw createRangeError(
      'ERR_OUT_OF_RANGE',
      `The value of "options.maxOutputLength" is out of range. Received ${maxOutputLength}`,
    );
  }
  return maxOutputLength;
}

function validateLevel(level: number | undefined): number | undefined {
  if (level === undefined || Number.isNaN(level)) return undefined;
  if (
    !Number.isFinite(level)
    || level < constants.Z_DEFAULT_COMPRESSION
    || level > constants.Z_BEST_COMPRESSION
  ) {
    throw createRangeError(
      'ERR_OUT_OF_RANGE',
      `The value of "options.level" is out of range. It must be >= -1 and <= 9. Received ${level}`,
    );
  }
  return Math.trunc(level);
}

function resolveChunkSize(maxOutputLength: number | undefined): number {
  if (maxOutputLength === undefined) return DEFAULT_CHUNK_SIZE;
  return Math.min(DEFAULT_CHUNK_SIZE, Math.max(MIN_CHUNK_SIZE, Math.floor(maxOutputLength) + 1));
}

function runPako(
  stream: Deflate | Inflate,
  input: Uint8Array,
  maxOutputLength?: number,
): Buffer {
  ensureGlobalBuffer();

  if (maxOutputLength !== undefined) {
    const originalOnData = stream.onData.bind(stream);
    let totalBytes = 0;
    stream.onData = (chunk: Uint8Array<ArrayBuffer>) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxOutputLength) {
        throw createRangeError(
          'ERR_BUFFER_TOO_LARGE',
          `Cannot create a Buffer larger than ${maxOutputLength} bytes`,
        );
      }
      originalOnData(chunk);
    };
  }

  stream.push(input, true);

  if (stream.err !== 0) {
    throw createZlibError(stream.err, stream.msg);
  }

  const { result } = stream;
  return Buffer.from(result.buffer, result.byteOffset, result.byteLength);
}

/** 同步 gzip 压缩，兼容 Node `zlib.gzipSync` 的 `level` 与 `maxOutputLength` 选项。 */
function gzipSync(input: ZlibInput, options?: ZlibOptions): Buffer {
  const maxOutputLength = validateMaxOutputLength(options?.maxOutputLength);
  const level = validateLevel(options?.level);
  const bytes = toBytes(input);
  const chunkSize = resolveChunkSize(maxOutputLength);
  const deflateOptions = level !== undefined
    ? { gzip: true, level, chunkSize }
    : { gzip: true, chunkSize };
  return runPako(new Deflate(deflateOptions), bytes, maxOutputLength);
}

/** 同步 gzip 解压，严格要求 RFC 1952 gzip 头并在流式解包阶段强锁 `maxOutputLength`。 */
function gunzipSync(input: ZlibInput, options?: ZlibOptions): Buffer {
  const maxOutputLength = validateMaxOutputLength(options?.maxOutputLength);
  const bytes = toBytes(input);
  const chunkSize = resolveChunkSize(maxOutputLength);
  return runPako(
    new Inflate({ windowBits: GZIP_WINDOW_BITS, chunkSize }),
    bytes,
    maxOutputLength,
  );
}

export { constants, gunzipSync, gzipSync };
export default { constants, gunzipSync, gzipSync };
